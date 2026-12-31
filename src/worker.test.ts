import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, hostError, test } from 'orca/testing'
import activate, { COMMAND_KEYS, type WorkerOptions } from './worker'

function extractToken(command: string): string {
  const match = command.match(/ORCAMON[a-z0-9]+/i)
  assert.ok(match, 'command should contain ORCAMON token')
  return match[0]
}

function formatCommandOutput(
  token: string,
  entries: Partial<Record<(typeof COMMAND_KEYS)[number], { code: number; out?: string[]; err?: string[] }>>
): string[] {
  const lines: string[] = []
  for (const key of COMMAND_KEYS) {
    const entry = entries[key] ?? { code: 127 }
    lines.push(
      `${token}_${key}_BEGIN`,
      ...(entry.out ?? []),
      '',
      `${token}_${key}_END_${entry.code}`,
      `${token}_${key}_ERR_BEGIN`,
      ...(entry.err ?? []),
      '',
      `${token}_${key}_ERR_END`
    )
  }
  return lines
}

function createWorker(
  hostCall: (method: string, args: any) => Promise<any>,
  options?: WorkerOptions
): (input?: any, ctx?: { signal: AbortSignal }) => Promise<any> {
  let handler: any
  const orca: any = {
    panels: { handle: (_name: string, fn: any) => { handler = fn } },
    host: { call: hostCall }
  }
  activate(orca, options)
  return (input, ctx) => handler(input, ctx ?? { signal: new AbortController().signal })
}

test('queries the selected workspace and closes the terminal', async () => {
  let command = '', closed = false
  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'ssh-workspace' }
    if (method === 'terminal.create') { assert.equal(args.workspaceId, 'ssh-workspace'); command = args.command; return { terminalId: 't1' } }
    if (method === 'terminal.close') { closed = true; return { closed: true } }
    if (method === 'terminal.read') {
      const token = extractToken(command)
      const lines = formatCommandOutput(token, { squeue: { code: 0, out: ['42|job|alice|gpu|PENDING|Resources|'] } })
      return { lines: [`${token}_INLINE_${lines.length}`, ...lines, `${token}_DONE`], truncated: false }
    }
    throw new Error(method)
  })
  const result = await run()
  assert.equal(result.jobs[0].detail, 'Resources')
  assert.equal(result.query.user, 'me')
  assert.equal(closed, true)
})

test('ignores echoed commands and closes after a read error', async () => {
  let command = '', closed = false, reads = 0
  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'w' }
    if (method === 'terminal.create') { command = args.command; return { terminalId: 't' } }
    if (method === 'terminal.read') { if (++reads === 1) return { lines: [command], truncated: false }; throw new Error('read failed') }
    if (method === 'terminal.close') { closed = true; return {} }
  }, { pollIntervalMs: 5 })
  const r = await run()
  assert.equal(reads, 2)
  assert.match(r.messages[0], /read failed/)
  assert.equal(closed, true)
})

test('returns surviving results when inline terminal output is truncated', async () => {
  let command = '', closed = false
  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'w' }
    if (method === 'terminal.create') { command = args.command; return { terminalId: 't' } }
    if (method === 'terminal.read') {
      const token = extractToken(command)
      return {
        lines: [
          `${token}_squeue_BEGIN`,
          '123_1|a|u|p|PENDING|Resources|',
          '',
          `${token}_squeue_END_0`,
          `${token}_sinfo_BEGIN`,
          '',
          `${token}_sinfo_END_0`,
          `${token}_sinfo_ERR_BEGIN`,
          '',
          `${token}_sinfo_ERR_END`,
          `${token}_DONE`
        ],
        truncated: true
      }
    }
    if (method === 'terminal.close') { closed = true; return {} }
  })
  const r = await run()
  assert.equal(r.jobs[0].id, '123_1')
  assert.equal(r.truncated, true)
  assert.match(r.messages.join(' '), /truncated/)
  assert.equal(closed, true)
})

test('uses compliant commands, isolates stderr, and strips OSC framing', async () => {
  let command = ''
  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'w', displayName: 'Cluster' }
    if (method === 'terminal.create') { command = args.command; return { terminalId: 't' } }
    if (method === 'terminal.close') return {}
    if (method === 'terminal.read') {
      const token = extractToken(command), lines: string[] = []
      for (const key of COMMAND_KEYS) {
        const code = key === 'bjobs' ? 0 : key === 'sacct' ? 1 : 127
        lines.push(
          `\x1b]133;A\x07${token}_${key}_BEGIN`,
          ...(key === 'bjobs' ? ['42|job|u|q|PEND|waiting| -'] : []),
          '',
          `${token}_${key}_END_${code}`,
          `\x1b]633;B\x1b\\${token}_${key}_ERR_BEGIN`,
          ...(key === 'bjobs' ? ['warning on stderr'] : key === 'sacct' ? ['accounting unavailable'] : []),
          '',
          `${token}_${key}_ERR_END`
        )
      }
      return { lines: [...lines, `${token}_DONE`], truncated: false }
    }
  })
  const result = await run()
  const unquoted = command.replace(/'\\''/g, "'")
  assert.match(unquoted, /jobid job_name user queue stat pend_reason exit_code delimiter='\|'/)
  assert.match(unquoted, /queue_name status njobs pend run delimiter='\|'/)
  assert.match(unquoted, /bjobs -a -u "\$u"/)
  assert.match(unquoted, /squeue -u "\$u"/)
  assert.match(unquoted, /sacct -u "\$u"/)
  assert.match(unquoted, /-o JobID,JobName/)
  assert.match(unquoted, /stty columns 10000/)
  assert.match(unquoted, /2>"\$tmp\/\$k\.err"/)
  assert.equal(result.jobs[0].detail, 'waiting')
  assert.match(result.messages[0], /accounting unavailable/)
  assert.equal(result.workspace, 'Cluster')
})

test('reads multi-chunk temp-file output exceeding 2000 lines without truncation', async () => {
  let command = '', closed = false
  let payloadLines: string[] = []
  let terminalBuffer: string[] = []
  const sentTexts: string[] = []

  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'big-cluster', displayName: 'BigCluster' }
    if (method === 'terminal.create') {
      command = args.command
      const token = extractToken(command)
      const squeueOut: string[] = []
      for (let i = 1; i <= 2500; i++) {
        squeueOut.push(`${i}|job_${i}|alice|gpu|${i % 3 === 0 ? 'PENDING' : 'RUNNING'}|${i % 3 === 0 ? 'Resources' : 'node1'}|`)
      }
      payloadLines = formatCommandOutput(token, {
        squeue: { code: 0, out: squeueOut },
        sinfo: { code: 0, out: ['gpu|up|1-00:00:00|64|alloc'] }
      })
      terminalBuffer = [`${token}_CHUNKED_${payloadLines.length}`]
      return { terminalId: 't-big' }
    }
    if (method === 'terminal.sendText') {
      sentTexts.push(args.text)
      const token = extractToken(command)
      const match = String(args.text).match(/^CHUNK:(\d+):(\d+):(\d+)$/)
      if (match) {
        const [, cid, startStr, endStr] = match
        const slice = payloadLines.slice(Number(startStr) - 1, Number(endStr))
        terminalBuffer.push(
          args.text,
          `${token}_CHUNK_${cid}_BEGIN`,
          ...slice,
          `${token}_CHUNK_${cid}_END`
        )
      }
      return { accepted: true }
    }
    if (method === 'terminal.read') {
      // Simulate Orca's 2000-line scrollback cap on every read
      const truncated = terminalBuffer.length > 2000
      return { lines: terminalBuffer.slice(-2000), truncated }
    }
    if (method === 'terminal.close') { closed = true; return { closed: true } }
    throw new Error(method)
  }, { chunkLines: 1000, maxTotalLines: 10000, pollIntervalMs: 1 })

  const result = await run()
  assert.equal(result.failed, false)
  assert.equal(result.jobs.length, 2500)
  assert.equal(result.queues.length, 1)
  assert.equal(result.truncated, undefined)
  assert.equal(result.chunksRead, 3)
  assert.equal(result.totalLines, payloadLines.length)
  assert.deepEqual(sentTexts, [
    'CHUNK:1:1:1000',
    'CHUNK:2:1001:2000',
    `CHUNK:3:2001:${payloadLines.length}`,
    'QUIT'
  ])
  assert.equal(closed, true)
})

test('caps oversized chunked output at maxTotalLines and reports guidance', async () => {
  let command = ''
  let payloadLines: string[] = []
  let terminalBuffer: string[] = []

  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'huge' }
    if (method === 'terminal.create') {
      command = args.command
      const token = extractToken(command)
      const bjobsOut = Array.from({ length: 50 }, (_, i) => `${i + 1}|sim_${i + 1}|bob|normal|RUN||`)
      payloadLines = formatCommandOutput(token, { bjobs: { code: 0, out: bjobsOut } })
      terminalBuffer = [`${token}_CHUNKED_${payloadLines.length}`]
      return { terminalId: 't-huge' }
    }
    if (method === 'terminal.sendText') {
      const token = extractToken(command)
      const match = String(args.text).match(/^CHUNK:(\d+):(\d+):(\d+)$/)
      if (match) {
        const [, cid, startStr, endStr] = match
        terminalBuffer = [
          `${token}_CHUNK_${cid}_BEGIN`,
          ...payloadLines.slice(Number(startStr) - 1, Number(endStr)),
          `${token}_CHUNK_${cid}_END`
        ]
      }
      return { accepted: true }
    }
    if (method === 'terminal.read') return { lines: terminalBuffer, truncated: false }
    if (method === 'terminal.close') return { closed: true }
  }, { chunkLines: 10, maxTotalLines: 25, pollIntervalMs: 1 })

  const result = await run({ user: 'all' })
  assert.equal(result.truncated, true)
  assert.equal(result.chunksRead, 3)
  assert.equal(result.totalLines, payloadLines.length)
  assert.match(result.messages.join(' '), /read first 25 lines across 3 chunks/)
  assert.match(result.messages.join(' '), /Narrow the user or queue filter/)
  assert.equal(result.query.user, 'all')
})

test('detects wrapped chunk overflowing terminal scrollback window', async () => {
  let command = ''
  let terminalBuffer: string[] = []

  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'wrap' }
    if (method === 'terminal.create') {
      command = args.command
      const token = extractToken(command)
      terminalBuffer = [`${token}_CHUNKED_1500`]
      return { terminalId: 't-wrap' }
    }
    if (method === 'terminal.sendText') {
      const token = extractToken(command)
      if (String(args.text).startsWith('CHUNK:1:')) {
        // BEGIN marker pushed out of scrollback window, only tail + END survive
        terminalBuffer = ['1|job|alice|gpu|RUNNING|node1|', `${token}_CHUNK_1_END`]
      } else if (String(args.text).startsWith('CHUNK:2:')) {
        terminalBuffer = [
          `${token}_CHUNK_2_BEGIN`,
          `${token}_squeue_BEGIN`,
          '2|job2|alice|gpu|RUNNING|node2|',
          '',
          `${token}_squeue_END_0`,
          `${token}_squeue_ERR_BEGIN`,
          '',
          `${token}_squeue_ERR_END`,
          `${token}_CHUNK_2_END`
        ]
      }
      return { accepted: true }
    }
    if (method === 'terminal.read') return { lines: terminalBuffer, truncated: true }
    if (method === 'terminal.close') return { closed: true }
  }, { chunkLines: 1000, maxTotalLines: 2000, pollIntervalMs: 1 })

  const result = await run()
  assert.equal(result.truncated, true)
  assert.equal(result.jobs[0].id, '2')
  assert.match(result.messages.join(' '), /exceeded the terminal scrollback window/)
})

test('builds user and queue filter flags safely and rejects invalid filters before opening a terminal', async () => {
  const createdCommands: string[] = []
  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'w' }
    if (method === 'terminal.create') { createdCommands.push(args.command); return { terminalId: 't' } }
    if (method === 'terminal.read') {
      const token = extractToken(createdCommands[createdCommands.length - 1])
      return { lines: [...formatCommandOutput(token, { squeue: { code: 0, out: [] } }), `${token}_DONE`], truncated: false }
    }
    if (method === 'terminal.close') return { closed: true }
  })

  const badUser = await run({ user: 'alice; rm -rf /' })
  assert.equal(badUser.failed, true)
  assert.match(badUser.messages[0], /Invalid user filter/)
  assert.equal(createdCommands.length, 0)

  const badQueue = await run({ queue: 'gpu$(id)' })
  assert.equal(badQueue.failed, true)
  assert.match(badQueue.messages[0], /Invalid queue\/partition filter/)
  assert.equal(createdCommands.length, 0)

  await run({ user: 'alice', queue: 'gpu,normal' })
  const unquotedSpecific = createdCommands[0].replace(/'\\''/g, "'")
  assert.match(unquotedSpecific, /bjobs -a -u 'alice' -q 'gpu,normal'/)
  assert.match(unquotedSpecific, /bqueues -noheader -o "[^"]+" 'gpu' 'normal'/)
  assert.match(unquotedSpecific, /squeue -u 'alice' -p 'gpu,normal'/)
  assert.match(unquotedSpecific, /sacct -u 'alice' -r 'gpu,normal'/)
  assert.match(unquotedSpecific, /sinfo -p 'gpu,normal'/)

  await run({ user: 'all' })
  const unquotedAll = createdCommands[1].replace(/'\\''/g, "'")
  assert.match(unquotedAll, /bjobs -a -u all/)
  assert.match(unquotedAll, /run_cmd squeue squeue -h/)
  assert.match(unquotedAll, /run_cmd sacct sacct -a -n/)
})

test('handles slow SSH startup, MOTD banners, CRLF lines, and retryable read errors', async () => {
  let command = '', reads = 0, closed = false
  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'ssh-slow', displayName: 'Remote HPC' }
    if (method === 'terminal.create') {
      await new Promise(r => setTimeout(r, 15))
      command = args.command
      return { terminalId: 't-ssh' }
    }
    if (method === 'terminal.read') {
      reads++
      if (reads === 1) return { lines: ['Welcome to HPC Login Node 03\r', 'Loading module slurm/23.02...\r'], truncated: false }
      if (reads === 2) throw hostError('unavailable', 'SSH channel busy', 5)
      if (reads === 3) return { lines: [command + '\r'], truncated: false }
      const token = extractToken(command)
      const out = formatCommandOutput(token, { squeue: { code: 0, out: ['99|train|alice|gpu|RUNNING|node07|'] } })
      return { lines: out.map(l => `${l}\r`).concat(`${token}_DONE\r`), truncated: false }
    }
    if (method === 'terminal.close') { closed = true; return { closed: true } }
  }, { pollIntervalMs: 5, maxPollIntervalMs: 20, maxReadRetries: 2, timeoutMs: 2000 })

  const result = await run()
  assert.equal(result.failed, false)
  assert.equal(result.jobs[0].id, '99')
  assert.equal(result.workspace, 'Remote HPC')
  assert.equal(reads, 4)
  assert.equal(closed, true)
})

test('reports clean timeout when remote SSH shell never responds', async () => {
  let closed = false
  const run = createWorker(async (method) => {
    if (method === 'workspace.readContext') return { workspaceId: 'ssh-hang' }
    if (method === 'terminal.create') return { terminalId: 't-hang' }
    if (method === 'terminal.read') return { lines: ['Connecting to login.cluster.local...'], truncated: false }
    if (method === 'terminal.close') { closed = true; return { closed: true } }
  }, { timeoutMs: 40, pollIntervalMs: 10, maxPollIntervalMs: 15 })

  const result = await run()
  assert.equal(result.failed, true)
  assert.match(result.messages[0], /timed out/i)
  assert.match(result.messages[0], /before the remote shell responded/i)
  assert.equal(closed, true)
})

test('salvages partial live results when a later scheduler command hangs until timeout', async () => {
  let command = '', closed = false
  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'ssh-partial', displayName: 'SlurmCluster' }
    if (method === 'terminal.create') { command = args.command; return { terminalId: 't-partial' } }
    if (method === 'terminal.read') {
      const token = extractToken(command)
      // squeue already completed, but sacct and sinfo are still hanging
      return {
        lines: [
          `${token}_squeue_BEGIN`,
          '501|live-job|alice|gpu|RUNNING|gpu-01|',
          '',
          `${token}_squeue_END_0`,
          `${token}_squeue_ERR_BEGIN`,
          '',
          `${token}_squeue_ERR_END`,
          `${token}_sacct_BEGIN`
        ],
        truncated: false
      }
    }
    if (method === 'terminal.close') { closed = true; return { closed: true } }
  }, { timeoutMs: 40, pollIntervalMs: 10, maxPollIntervalMs: 15 })

  const result = await run()
  assert.equal(result.failed, false)
  assert.equal(result.jobs.length, 1)
  assert.equal(result.jobs[0].id, '501')
  assert.match(result.messages.join(' '), /timed out.*sacct.*partial results/i)
  assert.equal(closed, true)
})

test('distinguishes AbortSignal cancellation from timeout and reports permission errors cleanly', async () => {
  let closed = false
  const controller = new AbortController()
  const runCancel = createWorker(async (method) => {
    if (method === 'workspace.readContext') return { workspaceId: 'w' }
    if (method === 'terminal.create') {
      setTimeout(() => controller.abort(), 15)
      return { terminalId: 't-cancel' }
    }
    if (method === 'terminal.read') return { lines: [], truncated: false }
    if (method === 'terminal.close') { closed = true; return { closed: true } }
  }, { timeoutMs: 2000, pollIntervalMs: 10 })

  const cancelled = await runCancel(undefined, { signal: controller.signal })
  assert.equal(cancelled.failed, true)
  assert.equal(cancelled.messages[0], 'Scheduler query cancelled.')
  assert.equal(closed, true)

  const runDenied = createWorker(async (method) => {
    if (method === 'workspace.readContext') return { workspaceId: 'w' }
    if (method === 'terminal.create') throw hostError('capability_denied', 'terminal:send not granted')
  })
  const denied = await runDenied()
  assert.equal(denied.failed, true)
  assert.match(denied.messages[0], /Missing terminal permission \(capability_denied\)/)
})

test('deduplicates concurrent identical refreshes and handles partial waiter cancellation', async () => {
  let creates = 0, closed = 0, command = ''
  let releaseRead!: () => void
  const readGate = new Promise<void>(resolve => { releaseRead = resolve })

  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'shared-ssh', displayName: 'Shared' }
    if (method === 'terminal.create') {
      creates++
      command = args.command
      return { terminalId: `t-${creates}` }
    }
    if (method === 'terminal.read') {
      await readGate
      const token = extractToken(command)
      return {
        lines: [...formatCommandOutput(token, { squeue: { code: 0, out: ['77|shared|alice|gpu|RUNNING|n1|'] } }), `${token}_DONE`],
        truncated: false
      }
    }
    if (method === 'terminal.close') { closed++; return { closed: true } }
  }, { pollIntervalMs: 5 })

  const c1 = new AbortController()
  const c2 = new AbortController()
  const p1 = run({ queue: 'gpu' }, { signal: c1.signal })
  const p2 = run({ queue: 'gpu' }, { signal: c2.signal })

  // Abort only the first waiter; second waiter should still complete on the same terminal.
  await new Promise(r => setTimeout(r, 10))
  c1.abort()
  const r1 = await p1
  assert.equal(r1.failed, true)
  assert.equal(r1.messages[0], 'Scheduler query cancelled.')

  releaseRead()
  const r2 = await p2
  assert.equal(r2.failed, false)
  assert.equal(r2.jobs[0].id, '77')
  assert.equal(creates, 1)
  assert.equal(closed, 1)
})


test('generated shell emits a completed command before the next command hangs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scheduler-test-'))
  writeFileSync(join(dir, 'bjobs'), "#!/bin/sh\nprintf '501|job|alice|gpu|RUN||\\n'\n", { mode: 0o755 })
  writeFileSync(join(dir, 'bqueues'), '#!/bin/sh\nsleep 5\n', { mode: 0o755 })
  let process: ReturnType<typeof spawn> | undefined
  let buffer = ''
  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'w' }
    if (method === 'terminal.create') {
      process = spawn('sh', ['-c', args.command], { env: { ...globalThis.process.env, PATH: `${dir}:${globalThis.process.env.PATH}` }, detached: true })
      process.stdout!.on('data', data => { buffer += data.toString() })
      return { terminalId: 't' }
    }
    if (method === 'terminal.read') return { lines: buffer.split('\n'), truncated: false }
    if (method === 'terminal.close') { if (process?.pid) globalThis.process.kill(-process.pid, 'SIGKILL'); return {} }
  }, { timeoutMs: 300, pollIntervalMs: 10, maxPollIntervalMs: 20 })
  try {
    const result = await run()
    assert.equal(result.jobs[0].id, '501')
    assert.match(result.messages.join(' '), /timed out.*partial results/i)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('salvages complete job lines when the 20000 line cap cuts off the end marker', async () => {
  let command = ''
  let buffer: string[] = []
  let payload: string[] = []
  const run = createWorker(async (method, args) => {
    if (method === 'workspace.readContext') return { workspaceId: 'w' }
    if (method === 'terminal.create') {
      command = args.command
      const token = extractToken(command)
      payload = formatCommandOutput(token, { bjobs: { code: 0, out: Array.from({ length: 21000 }, (_, i) => `${i + 1}|job|alice|gpu|RUN||`) } })
      buffer = [`${token}_CHUNKED_${payload.length}`]
      return { terminalId: 't' }
    }
    if (method === 'terminal.sendText') {
      const match = String(args.text).match(/^CHUNK:(\d+):(\d+):(\d+)$/)
      if (match) buffer = [`${extractToken(command)}_CHUNK_${match[1]}_BEGIN`, ...payload.slice(Number(match[2]) - 1, Number(match[3])), `${extractToken(command)}_CHUNK_${match[1]}_END`]
      return {}
    }
    if (method === 'terminal.read') return { lines: buffer, truncated: false }
    if (method === 'terminal.close') return {}
  }, { pollIntervalMs: 1 })
  const result = await run()
  assert.equal(result.failed, false)
  assert.equal(result.jobs.length, 19999)
  assert.equal(result.truncated, true)
  assert.match(result.messages.join(' '), /truncated/i)
})
