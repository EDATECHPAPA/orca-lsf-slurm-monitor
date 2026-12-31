import type { HostCallError, OrcaWorkerApi } from 'orca/worker'
import { combine, normalizeQuery, type NormalizedQuery, type RefreshQuery, type Snapshot } from './monitor'

export const COMMAND_KEYS = ['bjobs', 'bqueues', 'squeue', 'sacct', 'sinfo'] as const

export type WorkerOptions = {
  timeoutMs?: number
  commandTimeoutSec?: number
  pollIntervalMs?: number
  maxPollIntervalMs?: number
  chunkLines?: number
  maxTotalLines?: number
  maxReadRetries?: number
}

const DEFAULT_TIMEOUT_MS = 25000
const DEFAULT_COMMAND_TIMEOUT_SEC = 12
const DEFAULT_POLL_INTERVAL_MS = 150
const DEFAULT_MAX_POLL_INTERVAL_MS = 500
const DEFAULT_CHUNK_LINES = 1000
const DEFAULT_MAX_TOTAL_LINES = 20000
const DEFAULT_MAX_READ_RETRIES = 2
const TERMINAL_READ_MAX_LINES = 2000

const NO_SCHEDULER_MSG = 'No LSF or Slurm commands found in the workspace PATH.'

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function stripTerminalControl(lines: string[]): string {
  return lines
    .join('\n')
    .replace(/\r/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

export function buildQueryCommand(
  token: string,
  query: NormalizedQuery,
  options: { chunkLines: number; commandTimeoutSec: number }
): string {
  const bjobsQueue = query.queue ? ` -q ${shellQuote(query.queue)}` : ''
  const bqueuesArgs = query.queue
    ? ' ' + query.queue.split(',').filter(Boolean).map(shellQuote).join(' ')
    : ''
  const squeuePartition = query.queue ? ` -p ${shellQuote(query.queue)}` : ''
  const sacctPartition = query.queue ? ` -r ${shellQuote(query.queue)}` : ''
  const sinfoPartition = query.queue ? ` -p ${shellQuote(query.queue)}` : ''

  const bjobsFmt = `-noheader -o "jobid job_name user queue stat pend_reason exit_code delimiter='|'"`
  const bqueuesFmt = `-noheader -o "queue_name status njobs pend run delimiter='|'"`
  const squeueFmt = `-h -o '%i|%j|%u|%P|%T|%R|'`
  const sacctFmt = `-n -X -P -o JobID,JobName,User,Partition,State,ExitCode`
  const sinfoFmt = `-h -o '%P|%a|%l|%D|%t'`

  const bjobsCmd =
    query.userMode === 'all'
      ? `run_cmd bjobs bjobs -a -u all${bjobsQueue} ${bjobsFmt}`
      : query.userMode === 'specific'
        ? `run_cmd bjobs bjobs -a -u ${shellQuote(query.user)}${bjobsQueue} ${bjobsFmt}`
        : `if [ -n "$u" ]; then run_cmd bjobs bjobs -a -u "$u"${bjobsQueue} ${bjobsFmt}; else run_cmd bjobs bjobs -a${bjobsQueue} ${bjobsFmt}; fi`

  const bqueuesCmd = `run_cmd bqueues bqueues ${bqueuesFmt}${bqueuesArgs}`

  const squeueCmd =
    query.userMode === 'all'
      ? `run_cmd squeue squeue${squeuePartition} ${squeueFmt}`
      : query.userMode === 'specific'
        ? `run_cmd squeue squeue -u ${shellQuote(query.user)}${squeuePartition} ${squeueFmt}`
        : `if [ -n "$u" ]; then run_cmd squeue squeue -u "$u"${squeuePartition} ${squeueFmt}; else run_cmd squeue squeue${squeuePartition} ${squeueFmt}; fi`

  const sacctCmd =
    query.userMode === 'all'
      ? `run_cmd sacct sacct -a${sacctPartition} ${sacctFmt}`
      : query.userMode === 'specific'
        ? `run_cmd sacct sacct -u ${shellQuote(query.user)}${sacctPartition} ${sacctFmt}`
        : `if [ -n "$u" ]; then run_cmd sacct sacct -u "$u"${sacctPartition} ${sacctFmt}; else run_cmd sacct sacct${sacctPartition} ${sacctFmt}; fi`

  const sinfoCmd = `run_cmd sinfo sinfo${sinfoPartition} ${sinfoFmt}`

  // Use shell variable "$t" in printf so echoed command text never contains expanded markers.
  const script = [
    `stty columns 10000 2>/dev/null || true`,
    `tmp=$(mktemp -d) || exit 1`,
    `trap 'rm -rf "$tmp"' EXIT HUP INT TERM`,
    `out="$tmp/out.txt"`,
    `: > "$out"`,
    `t=${shellQuote(token)}`,
    `cr=$(printf '\\r')`,
    `u="\${USER:-$(id -un 2>/dev/null || whoami 2>/dev/null || true)}"`,
    `to=""`,
    `if command -v timeout >/dev/null 2>&1 && timeout 1 true 2>/dev/null; then to=${options.commandTimeoutSec}; fi`,
    `run_cmd() { k="$1"; shift; out="$tmp/$k.frame"; : > "$out"; printf '\\n%s_%s_BEGIN\\n' "$t" "$k" >> "$out"; if command -v "$k" >/dev/null 2>&1; then if [ -n "$to" ]; then timeout "$to" "$@" >> "$out" 2>"$tmp/$k.err"; else "$@" >> "$out" 2>"$tmp/$k.err"; fi; rc=$?; else rc=127; fi; printf '\\n%s_%s_END_%s\\n%s_%s_ERR_BEGIN\\n' "$t" "$k" "$rc" "$t" "$k" >> "$out"; cat "$tmp/$k.err" >> "$out" 2>/dev/null || true; printf '\\n%s_%s_ERR_END\\n' "$t" "$k" >> "$out"; cat "$out" >> "$tmp/all"; cat "$out"; }`,
    bjobsCmd,
    bqueuesCmd,
    squeueCmd,
    sacctCmd,
    sinfoCmd,
    `out="$tmp/all"`,
    `total=$(wc -l < "$out" | tr -d ' \\t')`,
    `if [ "\${total:-0}" -le ${options.chunkLines} ]; then printf '\\n%s_INLINE_%s\\n' "$t" "\${total:-0}"; cat "$out"; printf '\\n%s_DONE\\n' "$t"; else printf '\\n%s_CHUNKED_%s\\n' "$t" "$total"; while IFS= read -r req; do req=\${req%"$cr"}; case "$req" in QUIT) break ;; CHUNK:*) rest=\${req#CHUNK:}; cid=\${rest%%:*}; range=\${rest#*:}; start=\${range%%:*}; end=\${range#*:}; printf '\\n%s_CHUNK_%s_BEGIN\\n' "$t" "$cid"; sed -n "\${start},\${end}p" "$out"; printf '%s_CHUNK_%s_END\\n' "$t" "$cid" ;; esac; done; fi`
  ].join('; ')

  return `sh -c ${shellQuote(script)}`
}

export function parseCommandOutputs(text: string, token: string, salvageIncomplete = false): Record<string, { code: number; output: string }> {
  const outputs: Record<string, { code: number; output: string }> = {}
  for (const key of COMMAND_KEYS) {
    const match = text.match(new RegExp(`(?:^|\\n)${token}_${key}_BEGIN[ \\t]*\\n([\\s\\S]*?)\\n${token}_${key}_END_(\\d+)(?:\\s|$)`))
    if (match) {
      const code = Number(match[2])
      const error = text.match(new RegExp(`(?:^|\\n)${token}_${key}_ERR_BEGIN[ \\t]*\\n([\\s\\S]*?)\\n${token}_${key}_ERR_END(?:\\s|$)`))
      const errText = error?.[1]?.trim() || ''
      const outText = match[1]
      outputs[key] = {
        code,
        output: code === 0 ? outText : (errText || outText.trim() || (code === 124 ? 'command timed out' : ''))
      }
    } else if (salvageIncomplete) {
      const begin = text.match(new RegExp(`(?:^|\\n)${token}_${key}_BEGIN[ \\t]*\\n`))
      if (begin && begin.index !== undefined) {
        const remainder = text.slice(begin.index + begin[0].length)
        // Only complete lines are safe to parse at a truncated boundary.
        const lastNewline = remainder.lastIndexOf('\n')
        if (lastNewline >= 0) outputs[key] = { code: 0, output: remainder.slice(0, lastNewline) }
      }
    }
  }
  return outputs
}

function querySummary(query: NormalizedQuery): { user: string; queue?: string } {
  return query.queue ? { user: query.user, queue: query.queue } : { user: query.user }
}

function formatTimeoutSec(ms: number): string {
  const sec = ms / 1000
  return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`
}

function waitMs(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function isHostCallError(error: unknown): error is HostCallError {
  return error instanceof Error && typeof (error as Partial<HostCallError>).code === 'string'
}

function formatHostError(error: unknown, phase: string): string {
  if (isHostCallError(error)) {
    if (error.code === 'cancelled') return 'Scheduler query cancelled.'
    if (error.code === 'capability_denied' || error.code === 'consent_required' || error.code === 'not_permitted') {
      return `Missing terminal permission (${error.code}): ${error.message}`
    }
    if (error.code === 'timeout') {
      return `Host timed out while ${phase}: ${error.message}`
    }
    return `Scheduler query failed while ${phase} (${error.code}): ${error.message}`
  }
  return `Scheduler query failed while ${phase}: ${error instanceof Error ? error.message : String(error)}`
}

async function readTerminalWithRetry(
  orca: OrcaWorkerApi,
  terminalId: string,
  signal: AbortSignal,
  deadline: number,
  maxRetries: number
): Promise<{ lines: string[]; truncated: boolean }> {
  let attempt = 0
  while (true) {
    try {
      return await orca.host.call('terminal.read', { terminalId, maxLines: TERMINAL_READ_MAX_LINES })
    } catch (error) {
      const remaining = deadline - Date.now()
      if (isHostCallError(error) && error.retryable && attempt < maxRetries && remaining > 0 && !signal.aborted) {
        attempt++
        const delay = Math.min(error.retryAfterMs ?? 200 * attempt, remaining)
        await waitMs(delay, signal)
        if (signal.aborted) throw error
        continue
      }
      throw error
    }
  }
}

type InFlightEntry = {
  promise: Promise<Snapshot>
  waiters: number
  controller: AbortController
}

export default function activate(orca: OrcaWorkerApi, options?: WorkerOptions): void {
  const defaultTimeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const commandTimeoutSec = options?.commandTimeoutSec ?? DEFAULT_COMMAND_TIMEOUT_SEC
  const basePollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const maxPollIntervalMs = options?.maxPollIntervalMs ?? Math.max(basePollIntervalMs, DEFAULT_MAX_POLL_INTERVAL_MS)
  const chunkLines = Math.max(1, Math.min(1800, options?.chunkLines ?? DEFAULT_CHUNK_LINES))
  const maxTotalLines = Math.max(chunkLines, options?.maxTotalLines ?? DEFAULT_MAX_TOTAL_LINES)
  const maxReadRetries = Math.max(0, options?.maxReadRetries ?? DEFAULT_MAX_READ_RETRIES)

  const inFlight = new Map<string, InFlightEntry>()

  async function runRefresh(
    context: { workspaceId: string; displayName?: string },
    query: NormalizedQuery,
    signal: AbortSignal
  ): Promise<Snapshot> {
    const qSummary = querySummary(query)
    if (signal.aborted) return { jobs: [], queues: [], messages: ['Scheduler query cancelled.'], failed: true, query: qSummary }

    const timeoutMs = query.timeoutMs ?? defaultTimeoutMs
    const token = `ORCAMON${Date.now()}${Math.random().toString(36).slice(2)}`
    const command = buildQueryCommand(token, query, { chunkLines, commandTimeoutSec })
    const deadline = Date.now() + timeoutMs
    let terminalId: string | undefined
    let phase = 'opening terminal'

    try {
      const terminal = await orca.host.call('terminal.create', {
        workspaceId: context.workspaceId,
        title: 'Scheduler monitor',
        command
      })
      terminalId = terminal.terminalId
      if (signal.aborted) {
        return { jobs: [], queues: [], messages: ['Scheduler query cancelled.'], failed: true, query: qSummary }
      }

      phase = 'waiting for remote shell'
      let pollMs = basePollIntervalMs
      let lastText = ''
      let lastTruncated = false
      const liveOutputs: Record<string, { code: number; output: string }> = {}
      let sawProtocolMarker = false
      const markerRe = new RegExp(`(?:^|\\n)${token}_(?:INLINE_\\d+|CHUNKED_\\d+|DONE|(?:${COMMAND_KEYS.join('|')})_BEGIN)(?:\\s|$)`)
      const chunkedRe = new RegExp(`(?:^|\\n)${token}_CHUNKED_(\\d+)(?:\\s|$)`)
      const inlineRe = new RegExp(`(?:^|\\n)${token}_INLINE_(\\d+)(?:\\s|$)`)
      const doneRe = new RegExp(`(?:^|\\n)${token}_DONE(?:\\s|$)`)

      while (Date.now() < deadline && !signal.aborted) {
        const result = await readTerminalWithRetry(orca, terminalId, signal, deadline, maxReadRetries)
        const text = stripTerminalControl(result.lines)
        lastText = text
        lastTruncated = result.truncated
        Object.assign(liveOutputs, parseCommandOutputs(text, token))
        if (markerRe.test(text)) {
          sawProtocolMarker = true
          phase = 'running scheduler commands'
        }

        const chunkedMatch = text.match(chunkedRe)
        if (chunkedMatch) {
          const totalLines = Number(chunkedMatch[1])
          const cappedTotal = Math.min(totalLines, maxTotalLines)
          const expectedChunks = Math.ceil(cappedTotal / chunkLines)
          const chunks: string[] = []
          let chunkWindowTruncated = false
          let timedOutChunk = 0

          for (let chunkIdx = 1; chunkIdx <= expectedChunks; chunkIdx++) {
            if (signal.aborted) {
              return { jobs: [], queues: [], messages: ['Scheduler query cancelled.'], failed: true, query: qSummary }
            }
            if (Date.now() >= deadline) {
              timedOutChunk = chunkIdx
              break
            }
            const start = (chunkIdx - 1) * chunkLines + 1
            const end = Math.min(start + chunkLines - 1, cappedTotal)
            phase = `reading chunk ${chunkIdx}/${expectedChunks}`
            await orca.host.call('terminal.sendText', {
              terminalId,
              text: `CHUNK:${chunkIdx}:${start}:${end}`,
              enter: true
            })

            const chunkEndRe = new RegExp(`(?:^|\\n)${token}_CHUNK_${chunkIdx}_END(?:\\s|$)`)
            const chunkBodyRe = new RegExp(`(?:^|\\n)${token}_CHUNK_${chunkIdx}_BEGIN[ \\t]*\\n([\\s\\S]*?)\\n${token}_CHUNK_${chunkIdx}_END(?:\\s|$)`)
            let chunkReceived = false
            let chunkPollMs = basePollIntervalMs

            while (Date.now() < deadline && !signal.aborted) {
              const chunkRead = await readTerminalWithRetry(orca, terminalId, signal, deadline, maxReadRetries)
              const chunkText = stripTerminalControl(chunkRead.lines)
              if (chunkEndRe.test(chunkText)) {
                const bodyMatch = chunkText.match(chunkBodyRe)
                if (bodyMatch) {
                  chunks.push(bodyMatch[1])
                } else {
                  const endIndex = chunkText.search(chunkEndRe)
                  chunks.push(endIndex >= 0 ? chunkText.slice(0, endIndex) : chunkText)
                  chunkWindowTruncated = true
                }
                chunkReceived = true
                break
              }
              await waitMs(Math.min(chunkPollMs, Math.max(0, deadline - Date.now())), signal)
              chunkPollMs = Math.min(maxPollIntervalMs, Math.round(chunkPollMs * 1.3))
            }

            if (signal.aborted) {
              return { jobs: [], queues: [], messages: ['Scheduler query cancelled.'], failed: true, query: qSummary }
            }
            if (!chunkReceived) {
              timedOutChunk = chunkIdx
              break
            }
          }

          await orca.host.call('terminal.sendText', { terminalId, text: 'QUIT', enter: true }).catch(() => {})

          const combinedText = chunks.join('\n')
          const outputs = parseCommandOutputs(combinedText + '\n', token, totalLines > cappedTotal || chunkWindowTruncated || timedOutChunk > 0)
          const snapshot = combine(outputs)
          if (Object.values(outputs).some(output => output.code === 124) && !snapshot.failed) {
            snapshot.messages.push('A scheduler command timed out; showing partial results.')
          }
          snapshot.workspace = context.displayName || context.workspaceId
          snapshot.refreshedAt = Date.now()
          snapshot.query = qSummary
          snapshot.totalLines = totalLines
          snapshot.chunksRead = chunks.length

          if (timedOutChunk > 0) {
            const timeoutMsg = `Scheduler query timed out after ${formatTimeoutSec(timeoutMs)} while reading chunk ${timedOutChunk}/${expectedChunks}.`
            if (snapshot.failed) {
              return {
                jobs: [],
                queues: [],
                messages: [timeoutMsg],
                failed: true,
                workspace: snapshot.workspace,
                refreshedAt: snapshot.refreshedAt,
                query: qSummary,
                totalLines,
                chunksRead: chunks.length
              }
            }
            snapshot.truncated = true
            snapshot.messages = snapshot.messages.filter(m => m !== NO_SCHEDULER_MSG)
            snapshot.messages.push(`${timeoutMsg} Showing partial results.`)
          }

          if (totalLines > cappedTotal) {
            snapshot.truncated = true
            snapshot.messages = snapshot.messages.filter(m => m !== NO_SCHEDULER_MSG)
            snapshot.messages.push(
              `Scheduler output was truncated: had ${totalLines} lines; read first ${cappedTotal} lines across ${chunks.length} chunks. Narrow the user or queue filter to inspect all jobs.`
            )
          } else if (chunkWindowTruncated) {
            snapshot.truncated = true
            snapshot.messages = snapshot.messages.filter(m => m !== NO_SCHEDULER_MSG)
            snapshot.messages.push('A chunk exceeded the terminal scrollback window; narrow the user or queue filter and refresh.')
          }
          return snapshot
        }

        const outputs = { ...liveOutputs, ...parseCommandOutputs(text + (result.truncated ? '\n' : ''), token, result.truncated) }
        const finished = doneRe.test(text)
        if (finished && (Object.keys(outputs).length === COMMAND_KEYS.length || result.truncated)) {
          const snapshot = combine(outputs)
          const inlineMatch = text.match(inlineRe)
          if (inlineMatch) snapshot.totalLines = Number(inlineMatch[1])
          if (result.truncated) {
            snapshot.truncated = true
            snapshot.messages = snapshot.messages.filter(message => message !== NO_SCHEDULER_MSG)
            snapshot.messages.push('Terminal output was truncated; narrow the user or queue filter and refresh.')
          }
          if (Object.values(outputs).some(output => output.code === 124) && !snapshot.failed) {
            snapshot.messages.push('A scheduler command timed out; showing partial results.')
          }
          snapshot.workspace = context.displayName || context.workspaceId
          snapshot.refreshedAt = Date.now()
          snapshot.query = qSummary
          return snapshot
        }

        await waitMs(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal)
        pollMs = Math.min(maxPollIntervalMs, Math.round(pollMs * 1.3))
      }

      if (signal.aborted) {
        return { jobs: [], queues: [], messages: ['Scheduler query cancelled.'], failed: true, query: qSummary }
      }

      // Deadline expired: salvage partial results if any job command completed cleanly.
      const partialOutputs = { ...liveOutputs, ...parseCommandOutputs(lastText + (lastTruncated ? '\n' : ''), token, lastTruncated) }
      const missing = COMMAND_KEYS.filter(key => !partialOutputs[key])
      if (Object.keys(partialOutputs).length > 0) {
        const partialSnapshot = combine(partialOutputs)
        if (!partialSnapshot.failed) {
          partialSnapshot.messages = partialSnapshot.messages.filter(m => m !== NO_SCHEDULER_MSG)
          partialSnapshot.messages.push(
            `Scheduler query timed out after ${formatTimeoutSec(timeoutMs)} while waiting for ${missing.join(', ') || 'remaining output'}; showing partial results.`
          )
          if (lastTruncated) {
            partialSnapshot.truncated = true
            partialSnapshot.messages.push('Terminal output was truncated; narrow the user or queue filter and refresh.')
          }
          partialSnapshot.workspace = context.displayName || context.workspaceId
          partialSnapshot.refreshedAt = Date.now()
          partialSnapshot.query = qSummary
          return partialSnapshot
        }
      }

      const timeoutDetail = !sawProtocolMarker
        ? `Scheduler query timed out after ${formatTimeoutSec(timeoutMs)} before the remote shell responded (check SSH connection or shell startup).`
        : `Scheduler query timed out after ${formatTimeoutSec(timeoutMs)} while waiting for ${missing.join(', ') || 'scheduler commands'}.`

      return { jobs: [], queues: [], messages: [timeoutDetail], failed: true, query: qSummary }
    } catch (error) {
      if (signal.aborted) {
        return { jobs: [], queues: [], messages: ['Scheduler query cancelled.'], failed: true, query: qSummary }
      }
      return { jobs: [], queues: [], messages: [formatHostError(error, phase)], failed: true, query: qSummary }
    } finally {
      if (terminalId) await orca.host.call('terminal.close', { terminalId }).catch(() => {})
    }
  }

  orca.panels.handle('monitor.refresh', async (input: RefreshQuery | undefined, { signal }): Promise<Snapshot> => {
    if (signal.aborted) return { jobs: [], queues: [], messages: ['Scheduler query cancelled.'], failed: true }

    const parsed = normalizeQuery(input)
    if (!parsed.ok) {
      return { jobs: [], queues: [], messages: [parsed.error], failed: true }
    }
    const query = parsed.query
    const qSummary = querySummary(query)

    let context: { workspaceId?: string; displayName?: string } | null
    try {
      context = await orca.host.call('workspace.readContext', {})
    } catch (error) {
      return { jobs: [], queues: [], messages: [formatHostError(error, 'reading workspace context')], failed: true, query: qSummary }
    }
    if (signal.aborted) return { jobs: [], queues: [], messages: ['Scheduler query cancelled.'], failed: true, query: qSummary }
    if (!context?.workspaceId) {
      return { jobs: [], queues: [], messages: ['Select a workspace to monitor its scheduler.'], failed: true, query: qSummary }
    }

    const workspaceContext = { workspaceId: context.workspaceId, displayName: context.displayName }
    const dedupeKey = `${workspaceContext.workspaceId}::${query.user}::${query.queue ?? ''}`
    let entry = inFlight.get(dedupeKey)
    if (!entry) {
      const controller = new AbortController()
      const created: InFlightEntry = {
        controller,
        waiters: 0,
        promise: runRefresh(workspaceContext, query, controller.signal).finally(() => {
          if (inFlight.get(dedupeKey) === created) inFlight.delete(dedupeKey)
        })
      }
      inFlight.set(dedupeKey, created)
      entry = created
    }

    entry.waiters++
    return new Promise<Snapshot>(resolve => {
      let settled = false
      const cleanup = () => {
        if (settled) return false
        settled = true
        signal.removeEventListener('abort', onAbort)
        entry!.waiters--
        if (entry!.waiters <= 0) entry!.controller.abort()
        return true
      }
      const onAbort = () => {
        if (cleanup()) {
          resolve({ jobs: [], queues: [], messages: ['Scheduler query cancelled.'], failed: true, query: qSummary })
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      entry!.promise.then(
        snapshot => {
          if (cleanup()) resolve(snapshot)
        },
        error => {
          if (cleanup()) {
            resolve({
              jobs: [],
              queues: [],
              messages: [formatHostError(error, 'running scheduler refresh')],
              failed: true,
              query: qSummary
            })
          }
        }
      )
    })
  })
}
