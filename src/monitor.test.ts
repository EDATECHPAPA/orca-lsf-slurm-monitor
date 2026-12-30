import { assert, test } from 'orca/testing'
import { classify, combine, diagnostic, normalizeQuery, retainSnapshot } from './monitor'

test('normalizes scheduler states and diagnostics', () => {
  for (const s of ['RUN', 'RUNNING']) assert.equal(classify(s), 'RUN')
  for (const s of ['PEND', 'PENDING']) assert.equal(classify(s), 'PEND')
  for (const s of ['EXIT', 'DONE', 'FAILED', 'TIMEOUT', 'OUT_OF_MEMORY', 'CANCELLED by 42']) assert.equal(classify(s), 'EXIT')
  assert.equal(classify('mystery'), null)
  assert.match(diagnostic('OUT_OF_MEMORY', '0:9'), /memory.*signal: 0:9/i)
  assert.match(diagnostic('TIMEOUT', '0:0'), /time limit/i)
})

test('combines both schedulers, reasons, exits, and queues', () => {
  const result = combine({
    bjobs: {code: 0, output: '101|render|alice|normal|RUN||\n102|sim|bob|long|PEND|Not enough slots|\n103|old|alice|normal|EXIT||137'},
    bqueues: {code: 0, output: 'normal|Open:Active|2|1|1'},
    squeue: {code: 0, output: '201|train|carl|gpu|PENDING|Resources|\n202|run|carl|gpu|RUNNING|node1|'},
    sacct: {code: 0, output: '203|failed|carl|gpu|OUT_OF_MEMORY|0:9|\n204|slow|carl|gpu|TIMEOUT|0:0|\n203.batch|batch|carl|gpu|FAILED|1:0|'},
    sinfo: {code: 0, output: 'gpu*|up|1-00:00:00|4|idle'}
  })
  assert.equal(result.jobs.length, 7)
  assert.equal(result.jobs.find(j => j.id === '102')?.detail, 'Not enough slots')
  assert.equal(result.jobs.find(j => j.id === '201')?.detail, 'Resources')
  assert.match(result.jobs.find(j => j.id === '203')!.detail, /memory/)
  assert.match(result.jobs.find(j => j.id === '204')!.detail, /Time limit/)
  assert.equal(result.queues.length, 2)
})

test('reports unavailable and failed commands without losing other results', () => {
  const absent = {code: 127, output: ''}
  assert.match(combine({bjobs: absent, squeue: absent, sacct: absent}).messages[0], /No LSF or Slurm/)
  const partial = combine({bjobs: {code: 1, output: 'daemon unavailable'}, squeue: {code: 0, output: '1|job|u|p|RUNNING|node|'}})
  assert.equal(partial.jobs.length, 1)
  assert.match(partial.messages[0], /daemon unavailable/)
})

test('preserves embedded pipes, array IDs, multiline reasons and accounting failures', () => {
  const r = combine({
    bjobs: { code: 0, output: '11|long|name|alice|normal|PEND|waiting | for slots\n  on another host|-\n12|done|alice|normal|EXIT|-|137' },
    squeue: { code: 0, output: '123_1|train|alice|gpu|PENDING|Resources|priority|\n124|run|alice|gpu|RUNNING|node|' },
    sacct: { code: 0, output: '123_1|train|alice|gpu|COMPLETED|0:0|\n125|x|alice|gpu|NODE_FAIL|1:0|\n126|x|alice|gpu|PREEMPTED|0:0|\n127|x|alice|gpu|OUT_OF_MEMORY|0:9|\n127.batch|batch|alice|gpu|FAILED|1:0|' },
    bqueues: { code: 0, output: '' }, sinfo: { code: 0, output: '' }
  })
  assert.equal(r.jobs.find(j => j.id === '11')?.name, 'long|name')
  assert.equal(r.jobs.find(j => j.id === '11')?.detail, 'waiting|for slots on another host')
  assert.equal(r.jobs.find(j => j.id === '123_1')?.detail, 'Resources|priority')
  assert.equal(r.jobs.filter(j => j.id === '123_1').length, 1)
  assert.equal(r.jobs.length, 7)
  assert.equal(r.queues.length, 0)
  assert.match(r.jobs.find(j => j.id === '12')!.detail, /memory/)
  assert.match(combine({ squeue: {code: 0, output: '1|a|u|p|RUNNING|node|'}, sacct: {code: 1, output: 'slurmdbd unavailable'} }).messages[0], /slurmdbd unavailable/)
})

test('reassembles LSF records and deduplicates Slurm array IDs', () => {
  const r = combine({
    bjobs: { code: 0, output: '10[2]|a|u|q|PEND|waiting for\n  more slots|-\n11|b|u|q|EXIT|failure\n reason|137' },
    squeue: { code: 0, output: '123_[4]|a|u|q|PENDING|Resources|' },
    sacct: { code: 0, output: '123_4|a|u|q|COMPLETED|0:0' }
  })
  assert.equal(r.jobs[0].detail, 'waiting for more slots')
  assert.match(r.jobs[1].detail, /137.*failure reason/)
  assert.equal(r.jobs.length, 3)
})

test('retains the last successful snapshot when refresh fails', () => {
  const previous = combine({ squeue: { code: 0, output: '1|a|u|q|RUNNING|node|' } })
  const result = retainSnapshot(previous, { jobs: [], queues: [], messages: ['timeout'], failed: true })
  assert.equal(result.jobs[0].id, '1')
  assert.equal(result.messages[0], 'timeout')
  assert.equal(retainSnapshot(previous, { jobs: [], queues: [], messages: [] }).jobs.length, 0)
})

test('normalizes and validates user, queue, and timeout filters', () => {
  const def = normalizeQuery()
  assert.equal(def.ok, true)
  if (def.ok) assert.deepEqual(def.query, { userMode: 'me', user: 'me', queue: undefined, timeoutMs: undefined })

  const all = normalizeQuery({ user: ' * ', queue: ' gpu,normal ', timeoutMs: 999999 })
  assert.equal(all.ok, true)
  if (all.ok) assert.deepEqual(all.query, { userMode: 'all', user: 'all', queue: 'gpu,normal', timeoutMs: 60000 })

  const specific = normalizeQuery({ user: 'alice.smith', queue: 'sim_fast', timeoutMs: 250 })
  assert.equal(specific.ok, true)
  if (specific.ok) assert.deepEqual(specific.query, { userMode: 'specific', user: 'alice.smith', queue: 'sim_fast', timeoutMs: 1000 })

  for (const badUser of ['alice;id', '$(whoami)', 'a b', '`id`', 'u|v']) {
    const res = normalizeQuery({ user: badUser })
    assert.equal(res.ok, false)
  }
  for (const badQueue of ['gpu;rm -rf /', 'q$(id)', 'a b']) {
    const res = normalizeQuery({ queue: badQueue })
    assert.equal(res.ok, false)
  }
})

test('handles large outputs (>2500 jobs) and reports per-command timeouts cleanly', () => {
  const squeueLines: string[] = []
  const sacctLines: string[] = []
  for (let i = 1; i <= 2500; i++) {
    squeueLines.push(`${i}|sim_${i}|alice|gpu|${i % 2 === 0 ? 'RUNNING' : 'PENDING'}|${i % 2 === 0 ? 'node1' : 'Resources'}|`)
  }
  // 500 overlapping + 500 finished jobs in sacct
  for (let i = 2001; i <= 3000; i++) {
    sacctLines.push(`${i}|sim_${i}|alice|gpu|COMPLETED|0:0|`)
  }
  const result = combine({
    squeue: { code: 0, output: squeueLines.join('\n') },
    sacct: { code: 0, output: sacctLines.join('\n') },
    sinfo: { code: 0, output: 'gpu|up|1-00:00:00|32|mix' }
  })
  assert.equal(result.failed, false)
  assert.equal(result.jobs.length, 3000)
  assert.equal(result.queues.length, 1)

  const timedOut = combine({
    squeue: { code: 0, output: '1|sim|alice|gpu|RUNNING|node1|' },
    sacct: { code: 124, output: '' }
  })
  assert.equal(timedOut.failed, false)
  assert.equal(timedOut.jobs.length, 1)
  assert.match(timedOut.messages[0], /sacct: command timed out/)
})
