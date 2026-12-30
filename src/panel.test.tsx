import { assert, mockHost, mount, test } from 'orca/testing'
import type { RefreshQuery, Snapshot } from './monitor'
import * as panel from './panel'

const sampleSnapshot: Snapshot = {
  workspace: 'HPC-Cluster',
  refreshedAt: 1735600000000,
  query: { user: 'me' },
  jobs: [
    { scheduler: 'Slurm', id: '101', name: 'train', user: 'alice', queue: 'gpu', state: 'RUNNING', group: 'RUN', detail: '' },
    { scheduler: 'LSF', id: '102', name: 'sim', user: 'alice', queue: 'normal', state: 'PEND', group: 'PEND', detail: 'Not enough slots' },
    { scheduler: 'Slurm', id: '103', name: 'oom-job', user: 'alice', queue: 'gpu', state: 'OUT_OF_MEMORY', group: 'EXIT', detail: 'Possible out of memory; inspect memory limits and usage · Exit code/signal: 0:9' }
  ],
  queues: ['LSF: normal|Open:Active|2|1|1', 'Slurm: gpu|up|1-00:00:00|8|mix'],
  messages: []
}

test('renders jobs by group, diagnostics, scope, and queues cleanly', async () => {
  const host = mockHost({
    requests: {
      'monitor.refresh': sampleSnapshot
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])

  assert.ok(view.find({ type: 'Heading', text: 'Jobs' }))
  assert.ok(view.find({ type: 'Heading', text: 'RUN (1)' }))
  assert.ok(view.find({ type: 'Heading', text: 'PEND (1)' }))
  assert.ok(view.find({ type: 'Heading', text: 'EXIT (1)' }))
  assert.ok(view.find({ type: 'Text', text: /Workspace: HPC-Cluster/ }))
  assert.ok(view.find({ type: 'Text', text: 'Scope: current user' }))
  assert.ok(view.find({ type: 'Text', text: /Not enough slots/ }))
  assert.ok(view.find({ type: 'Text', text: /Possible out of memory/ }))
  assert.ok(view.find({ type: 'Text', text: /Slurm: gpu\|up/ }))
  await view.unmount()
})

test('filters displayed job groups via status buttons', async () => {
  const host = mockHost({ requests: { 'monitor.refresh': sampleSnapshot } })
  const view = await mount(panel, { host })

  await view.press({ type: 'Button', text: 'PEND' })
  assert.equal(view.find({ type: 'Heading', text: 'RUN (1)' }), null)
  assert.ok(view.find({ type: 'Heading', text: 'PEND (1)' }))
  assert.equal(view.find({ type: 'Heading', text: 'EXIT (1)' }), null)

  await view.press({ type: 'Button', text: 'EXIT' })
  assert.equal(view.find({ type: 'Heading', text: 'PEND (1)' }), null)
  assert.ok(view.find({ type: 'Heading', text: 'EXIT (1)' }))

  await view.press({ type: 'Button', text: 'ALL' })
  assert.ok(view.find({ type: 'Heading', text: 'RUN (1)' }))
  assert.ok(view.find({ type: 'Heading', text: 'PEND (1)' }))
  assert.ok(view.find({ type: 'Heading', text: 'EXIT (1)' }))
  await view.unmount()
})

test('passes user and queue filter inputs to monitor.refresh', async () => {
  const seenInputs: Array<RefreshQuery | undefined> = []
  const host = mockHost({
    requests: {
      'monitor.refresh': (input: RefreshQuery | undefined) => {
        seenInputs.push(input)
        return {
          ...sampleSnapshot,
          query: { user: input?.user ?? 'me', ...(input?.queue ? { queue: input.queue } : {}) }
        }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.equal(seenInputs.length, 1)
  assert.equal(seenInputs[0], undefined)

  await view.type({ type: 'Input', label: 'User' }, 'alice')
  await view.type({ type: 'Input', label: 'Queue' }, 'gpu', { submit: true })

  assert.equal(seenInputs.length, 2)
  assert.deepEqual(seenInputs[1], { user: 'alice', queue: 'gpu' })
  assert.ok(view.find({ type: 'Text', text: 'Scope: alice · Queue: gpu' }))
  await view.unmount()
})

test('retains previous jobs when a subsequent refresh fails', async () => {
  let calls = 0
  const host = mockHost({
    requests: {
      'monitor.refresh': () => {
        calls++
        if (calls === 1) return sampleSnapshot
        return {
          jobs: [],
          queues: [],
          messages: ['Scheduler query timed out after 25s before the remote shell responded.'],
          failed: true
        }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Text', text: /Slurm 101 · train/ }))

  await view.press({ type: 'Button', text: 'Refresh' })
  assert.ok(view.find({ type: 'Text', text: /Slurm 101 · train/ }))
  const errNode = view.find({ type: 'Text', text: /Refresh failed: Scheduler query timed out/ })
  assert.ok(errNode)
  assert.equal(errNode.props.tone, 'danger')
  await view.unmount()
})

test('renders truncation warning alongside jobs and disables button while refreshing', async () => {
  let resolveSecond!: (snap: Snapshot) => void
  let calls = 0
  const host = mockHost({
    requests: {
      'monitor.refresh': () => {
        calls++
        if (calls === 1) {
          return {
            ...sampleSnapshot,
            truncated: true,
            messages: ['Scheduler output had 25000 lines; read first 20000 lines across 20 chunks.']
          }
        }
        return new Promise<Snapshot>(resolve => { resolveSecond = resolve })
      }
    }
  })

  const view = await mount(panel, { host })
  const warnNode = view.find({ type: 'Text', text: /read first 20000 lines/ })
  assert.ok(warnNode)
  assert.equal(warnNode.props.tone, 'warning')
  assert.ok(view.find({ type: 'Text', text: /Slurm 101 · train/ }))

  // Trigger a slow refresh and verify busy state disables Refresh
  const pressPromise = view.press({ type: 'Button', text: 'Refresh' })
  await new Promise(r => setTimeout(r, 10))
  const refreshingBtn = view.find({ type: 'Button', text: 'Refreshing…' })
  assert.ok(refreshingBtn)
  assert.equal(refreshingBtn.disabled, true)

  resolveSecond(sampleSnapshot)
  await pressPromise
  const readyBtn = view.find({ type: 'Button', text: 'Refresh' })
  assert.ok(readyBtn)
  assert.equal(readyBtn.disabled, false)
  await view.unmount()
})
