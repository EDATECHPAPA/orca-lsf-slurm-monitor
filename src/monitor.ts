export type Job = { scheduler: string; id: string; name: string; user: string; queue: string; state: string; group: 'RUN' | 'PEND' | 'EXIT'; detail: string }
export type RefreshQuery = {
  user?: string
  queue?: string
  timeoutMs?: number
}
export type NormalizedQuery = {
  userMode: 'me' | 'all' | 'specific'
  user: string
  queue?: string
  timeoutMs?: number
}
export type Snapshot = {
  jobs: Job[]
  queues: string[]
  messages: string[]
  failed?: boolean
  workspace?: string
  refreshedAt?: number
  query?: { user: string; queue?: string }
  truncated?: boolean
  totalLines?: number
  chunksRead?: number
}

const USER_FILTER_RE = /^[A-Za-z0-9._@,-]{1,128}$/
const QUEUE_FILTER_RE = /^[A-Za-z0-9._,-]{1,128}$/

export function normalizeQuery(input?: RefreshQuery): { ok: true; query: NormalizedQuery } | { ok: false; error: string } {
  const rawUser = (input?.user ?? '').trim()
  let userMode: NormalizedQuery['userMode'] = 'me'
  let user = 'me'
  if (rawUser) {
    const lower = rawUser.toLowerCase()
    if (lower === 'me') {
      userMode = 'me'
      user = 'me'
    } else if (lower === 'all' || rawUser === '*') {
      userMode = 'all'
      user = 'all'
    } else if (USER_FILTER_RE.test(rawUser)) {
      userMode = 'specific'
      user = rawUser
    } else {
      return { ok: false, error: 'Invalid user filter: use a username, "me", or "all".' }
    }
  }

  const rawQueue = (input?.queue ?? '').trim()
  let queue: string | undefined
  if (rawQueue) {
    if (!QUEUE_FILTER_RE.test(rawQueue)) {
      return { ok: false, error: 'Invalid queue/partition filter: use letters, digits, ".", "_", "-", or ",".' }
    }
    queue = rawQueue
  }

  let timeoutMs: number | undefined
  if (typeof input?.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)) {
    timeoutMs = Math.max(1000, Math.min(60000, Math.round(input.timeoutMs)))
  }

  return { ok: true, query: { userMode, user, queue, timeoutMs } }
}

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
  const seen = new Set<string>()
  for (const [key, label] of [['bjobs', 'LSF'], ['squeue', 'Slurm'], ['sacct', 'Slurm']] as const) {
    const result = outputs[key]
    if (!result || result.code === 127) continue
    if (result.code !== 0) {
      const fallback = result.code === 124 ? 'command timed out' : 'command failed'
      messages.push(`${key}: ${result.output.trim() || fallback}`)
      continue
    }
    const parsed = parseJobs(label, result.output, key === 'sacct')
    for (const job of parsed) {
      const dedupeKey = `${job.scheduler}:${job.scheduler === 'Slurm' ? normalizeSlurmId(job.id) : job.id}`
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey)
        jobs.push(job)
      }
    }
  }
  for (const key of ['bqueues', 'sinfo']) {
    const r = outputs[key]
    if (r?.code === 0) queues.push(...r.output.split(/\r?\n/).filter(Boolean).map(x => `${key === 'bqueues' ? 'LSF' : 'Slurm'}: ${x}`))
    else if (r && r.code !== 127) {
      const fallback = r.code === 124 ? 'command timed out' : 'command failed'
      messages.push(`${key}: ${r.output.trim() || fallback}`)
    }
  }
  if (['bjobs', 'squeue', 'sacct'].every(k => !outputs[k] || outputs[k].code === 127)) messages.push('No LSF or Slurm commands found in the workspace PATH.')
  const queried = ['bjobs', 'squeue', 'sacct'].map(key => outputs[key]).filter(Boolean)
  return { jobs, queues, messages, failed: !queried.some(result => result.code === 0) }
}

export function retainSnapshot(previous: Snapshot | null, incoming: Snapshot): Snapshot {
  if (!incoming.failed || !previous) return incoming
  return { ...previous, messages: incoming.messages, failed: true }
}
