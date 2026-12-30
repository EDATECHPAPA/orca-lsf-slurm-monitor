export type Job = { scheduler: string; id: string; name: string; user: string; queue: string; state: string; group: 'RUN' | 'PEND' | 'EXIT'; detail: string }
export type Snapshot = { jobs: Job[]; queues: string[]; messages: string[]; failed?: boolean; workspace?: string; refreshedAt?: number }

export function classify(state: string): Job['group'] | null {
  const s = state.toUpperCase().trim().replace(/[+ ].*$/, '')
  if (['RUN', 'RUNNING', 'R', 'SUSP', 'SSUSP', 'USUSP', 'PSUSP', 'SUSPENDED', 'COMPLETING', 'CG'].includes(s)) return 'RUN'
  if (['PEND', 'PENDING', 'PD', 'CONFIGURING', 'CF', 'REQUEUED', 'RESIZING'].includes(s)) return 'PEND'
  if (['EXIT', 'DONE', 'FAILED', 'TIMEOUT', 'OUT_OF_MEMORY', 'CANCELLED', 'NODE_FAIL', 'PREEMPTED', 'BOOT_FAIL', 'DEADLINE', 'COMPLETED', 'F', 'TO', 'OOM', 'CA', 'CD'].includes(s)) return 'EXIT'
  return null
}
export function diagnostic(state: string, code: string, reason = ''): string {
  const parts: string[] = []
  if (/OUT_OF_MEMORY|OOM/i.test(state + ' ' + reason) || /^137(?::|$)/.test(code)) parts.push('Possible out of memory; inspect memory limits and usage')
  if (/TIMEOUT|TIME LIMIT/i.test(state + ' ' + reason)) parts.push('Time limit reached; inspect the requested wall time')
  if (code && code !== '-' && code !== '0:0' && code !== '0') parts.push(`Exit code/signal: ${code}`)
  if (reason && reason !== 'None' && reason !== '-') parts.push(reason)
  return parts.join(' · ')
}
export function parseJobs(scheduler: string, output: string, accounting = false): Job[] {
  const jobs: Job[] = []
  const lines = scheduler === 'LSF' ? output.split(/\r?\n/).reduce<string[]>((records, line) => {
    if (/^\d+(?:\[\d+\])?\|/.test(line)) records.push(line)
    else if (records.length && line.trim()) records[records.length - 1] += ` ${line.trim()}`
    return records
  }, []) : output.split(/\r?\n/)
  for (const line of lines) {
    if (!line.trim()) continue
    const fields = line.split('|').map(x => x.trim())
    const id = fields[0]
    if (!id || /\.(batch|extern|\d+)$/.test(id)) continue
    // The name and reason may contain pipes. Find the state after the fixed identity fields;
    // user and partition are the two fields immediately before it.
    let stateIndex = -1
    for (let i = 4; i < fields.length; i++) {
      if (classify(fields[i])) { stateIndex = i; break }
    }
    if (stateIndex < 4) {
      // LSF can wrap a pending reason onto continuation lines.
      const previous = jobs[jobs.length - 1]
      if (previous?.group === 'PEND') previous.detail += ` ${line.trim()}`
      continue
    }
    const state = fields[stateIndex], group = classify(state)!
    const name = fields.slice(1, stateIndex - 2).join('|')
    const user = fields[stateIndex - 2], queue = fields[stateIndex - 1]
    const tail = fields.slice(stateIndex + 1)
    let reason = '', code = ''
    if (accounting) code = tail[0] || ''
    else if (scheduler === 'LSF') { code = tail.pop() || ''; reason = tail.join('|') }
    else reason = tail.join('|').replace(/\|$/, '')
    jobs.push({ scheduler, id, name, user, queue, state, group, detail: group === 'PEND' ? (reason === '-' || reason === 'None' ? '' : reason) : group === 'EXIT' ? diagnostic(state, code, reason) : '' })
  }
  return jobs
}
export function normalizeSlurmId(id: string): string {
  return id.replace(/_\[(\d+)\]$/, '_$1')
}
export function combine(outputs: Record<string, { code: number; output: string }>): Snapshot {
  const jobs: Job[] = [], queues: string[] = [], messages: string[] = []
  for (const [key, label] of [['bjobs', 'LSF'], ['squeue', 'Slurm'], ['sacct', 'Slurm']] as const) {
    const result = outputs[key]
    if (!result || result.code === 127) continue
    if (result.code !== 0) { messages.push(`${key}: ${result.output.trim() || 'command failed'}`); continue }
    const parsed = parseJobs(label, result.output, key === 'sacct')
    for (const job of parsed) {
      const existing = jobs.find(x => x.scheduler === job.scheduler && (x.scheduler === 'Slurm' ? normalizeSlurmId(x.id) === normalizeSlurmId(job.id) : x.id === job.id))
      if (!existing) jobs.push(job)
    }
  }
  for (const key of ['bqueues', 'sinfo']) {
    const r = outputs[key]
    if (r?.code === 0) queues.push(...r.output.split(/\r?\n/).filter(Boolean).map(x => `${key === 'bqueues' ? 'LSF' : 'Slurm'}: ${x}`))
    else if (r && r.code !== 127) messages.push(`${key}: ${r.output.trim() || 'command failed'}`)
  }
  if (['bjobs', 'squeue', 'sacct'].every(k => !outputs[k] || outputs[k].code === 127)) messages.push('No LSF or Slurm commands found in the workspace PATH.')
  const queried = ['bjobs', 'squeue', 'sacct'].map(key => outputs[key]).filter(Boolean)
  return { jobs, queues, messages, failed: !queried.some(result => result.code === 0) }
}

export function retainSnapshot(previous: Snapshot | null, incoming: Snapshot): Snapshot {
  if (!incoming.failed || !previous) return incoming
  return { ...previous, messages: incoming.messages, failed: true }
}
