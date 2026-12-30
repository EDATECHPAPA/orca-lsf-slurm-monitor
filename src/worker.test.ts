import { assert, test } from 'orca/testing'
import activate from './worker'

test('queries the selected workspace and closes the terminal', async () => {
  let handler: any, command = '', closed = false
  const orca: any = {
    panels: { handle: (_name: string, fn: any) => { handler = fn } },
    host: { call: async (method: string, args: any) => {
      if (method === 'workspace.readContext') return { workspaceId: 'ssh-workspace' }
      if (method === 'terminal.create') { assert.equal(args.workspaceId, 'ssh-workspace'); command = args.command; return {terminalId: 't1'} }
      if (method === 'terminal.close') { closed = true; return {closed: true} }
      if (method === 'terminal.read') {
        const token = command.match(/ORCAMON[a-z0-9]+/i)![0]
        const lines: string[] = []
        for (const key of ['bjobs', 'bqueues', 'squeue', 'sacct', 'sinfo']) {
          lines.push(`${token}_${key}_BEGIN`, ...(key === 'squeue' ? ['42|job|alice|gpu|PENDING|Resources|'] : []), '', `${token}_${key}_END_${key === 'squeue' ? 0 : 127}`, `${token}_${key}_ERR_BEGIN`, '', `${token}_${key}_ERR_END`)
        }
        return { lines, truncated: false }
      }
      throw new Error(method)
    } }
  }
  activate(orca)
  const result = await handler(undefined, {signal: new AbortController().signal})
  assert.equal(result.jobs[0].detail, 'Resources')
  assert.equal(closed, true)
})
test('ignores echoed commands and closes after a read error', async () => {
  let handler: any, command = '', closed = false, reads = 0
  const orca: any = { panels: { handle: (_: string, fn: any) => { handler = fn } }, host: { call: async (method: string, args: any) => {
    if (method === 'workspace.readContext') return {workspaceId: 'w'}
    if (method === 'terminal.create') { command = args.command; return {terminalId: 't'} }
    if (method === 'terminal.read') { if (++reads === 1) return {lines: [command], truncated: false}; throw new Error('read failed') }
    if (method === 'terminal.close') { closed = true; return {} }
  } } }
  activate(orca)
  const r = await handler(undefined, {signal: new AbortController().signal})
  assert.equal(reads, 2)
  assert.match(r.messages[0], /read failed/)
  assert.equal(closed, true)
})
test('returns surviving results when terminal output is truncated', async () => {
  let handler: any, command = '', closed = false
  const orca: any = { panels: { handle: (_: string, fn: any) => { handler = fn } }, host: { call: async (method: string, args: any) => {
    if (method === 'workspace.readContext') return {workspaceId: 'w'}
    if (method === 'terminal.create') { command = args.command; return {terminalId: 't'} }
    if (method === 'terminal.read') { const token = command.match(/ORCAMON[a-z0-9]+/i)![0]; return {lines: [`${token}_squeue_BEGIN`, '123_1|a|u|p|PENDING|Resources|', '', `${token}_squeue_END_0`, `${token}_sinfo_BEGIN`, '', `${token}_sinfo_END_0`, `${token}_sinfo_ERR_BEGIN`, '', `${token}_sinfo_ERR_END`], truncated: true} }
    if (method === 'terminal.close') { closed = true; return {} }
  } } }
  activate(orca)
  const r = await handler(undefined, {signal: new AbortController().signal})
  assert.equal(r.jobs[0].id, '123_1')
  assert.match(r.messages.join(' '), /truncated/)
  assert.equal(closed, true)
})

test('uses compliant commands, isolates stderr, and strips OSC framing', async () => {
  let handler: any, command = ''
  const orca: any = { panels: { handle: (_: string, fn: any) => { handler = fn } }, host: { call: async (method: string, args: any) => {
    if (method === 'workspace.readContext') return { workspaceId: 'w', displayName: 'Cluster' }
    if (method === 'terminal.create') { command = args.command; return { terminalId: 't' } }
    if (method === 'terminal.close') return {}
    if (method === 'terminal.read') {
      const token = command.match(/ORCAMON[a-z0-9]+/i)![0], lines: string[] = []
      for (const key of ['bjobs', 'bqueues', 'squeue', 'sacct', 'sinfo']) {
        const code = key === 'bjobs' ? 0 : key === 'sacct' ? 1 : 127
        lines.push(`\x1b]133;A\x07${token}_${key}_BEGIN`, ...(key === 'bjobs' ? ['42|job|u|q|PEND|waiting| -'] : []), '', `${token}_${key}_END_${code}`, `\x1b]633;B\x1b\\${token}_${key}_ERR_BEGIN`, ...(key === 'bjobs' ? ['warning on stderr'] : key === 'sacct' ? ['accounting unavailable'] : []), '', `${token}_${key}_ERR_END`)
      }
      return { lines, truncated: false }
    }
  } } }
  activate(orca)
  const result = await handler(undefined, { signal: new AbortController().signal })
  const unquoted = command.replace(/'\\''/g, "'")
  assert.match(unquoted, /jobid job_name user queue stat pend_reason exit_code delimiter='\|'/)
  assert.match(unquoted, /queue_name status njobs pend run delimiter='\|'/)
  assert.match(unquoted, /squeue -u "\$USER"/)
  assert.match(unquoted, /-o JobID,JobName/)
  assert.match(unquoted, /stty columns 10000/)
  assert.match(unquoted, /2>"\$tmp\/bjobs.err"/)
  assert.equal(result.jobs[0].detail, 'waiting')
  assert.match(result.messages[0], /accounting unavailable/)
  assert.equal(result.workspace, 'Cluster')
})
