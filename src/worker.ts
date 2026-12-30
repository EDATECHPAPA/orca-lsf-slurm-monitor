import type { OrcaWorkerApi } from 'orca/worker'
import { combine, type Snapshot } from './monitor'

// A unique delimiter separates each command and its exit status in terminal output.
const commands: Record<string, string> = {
  bjobs: `bjobs -a -noheader -o "jobid job_name user queue stat pend_reason exit_code delimiter='|'"`,
  bqueues: `bqueues -noheader -o "queue_name status njobs pend run delimiter='|'"`,
  squeue: `squeue -u "$USER" -h -o '%i|%j|%u|%P|%T|%R|'`,
  sacct: "sacct -n -X -P -o JobID,JobName,User,Partition,State,ExitCode",
  sinfo: "sinfo -h -o '%P|%a|%l|%D|%t'"
}
export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('monitor.refresh', async (_input, { signal }): Promise<Snapshot> => {
    if (signal.aborted) return { jobs: [], queues: [], messages: ['Scheduler query cancelled.'], failed: true }
    const context = await orca.host.call('workspace.readContext', {})
    if (signal.aborted) return { jobs: [], queues: [], messages: ['Scheduler query cancelled.'], failed: true }
    if (!context?.workspaceId) return { jobs: [], queues: [], messages: ['Select a workspace to monitor its scheduler.'], failed: true }
    const token = `ORCAMON${Date.now()}${Math.random().toString(36).slice(2)}`
    const body = `stty columns 10000 2>/dev/null || true; tmp=$(mktemp -d) || exit 1; trap 'rm -rf "$tmp"' EXIT HUP INT TERM; ` + Object.entries(commands).map(([key, cmd]) => `printf '\\n${token}_${key}_BEGIN\\n'; if command -v ${key} >/dev/null 2>&1; then ${cmd} 2>"$tmp/${key}.err"; rc=$?; else rc=127; fi; printf '\\n${token}_${key}_END_%s\\n' "$rc"; printf '${token}_${key}_ERR_BEGIN\\n'; cat "$tmp/${key}.err" 2>/dev/null || true; printf '\\n${token}_${key}_ERR_END\\n'`).join('; ')

    let terminalId: string | undefined
    try {
      const terminal = await orca.host.call('terminal.create', { workspaceId: context.workspaceId, title: 'Scheduler monitor', command: `sh -c '${body.replace(/'/g, "'\\''")}'` })
      terminalId = terminal.terminalId
      const deadline = Date.now() + 20000
      while (Date.now() < deadline && !signal.aborted) {
        const result = await orca.host.call('terminal.read', { terminalId, maxLines: 2000 })
        const text = result.lines.join('\n').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        const outputs: Record<string, { code: number; output: string }> = {}
        for (const key of Object.keys(commands)) {
          const match = text.match(new RegExp(`(?:^|\\n)${token}_${key}_BEGIN\\s*\\n([\\s\\S]*?)\\n${token}_${key}_END_(\\d+)(?:\\s|$)`))
          if (match) {
            const error = text.match(new RegExp(`(?:^|\\n)${token}_${key}_ERR_BEGIN\\s*\\n([\\s\\S]*?)\\n${token}_${key}_ERR_END(?:\\s|$)`))
            outputs[key] = { output: Number(match[2]) === 0 ? match[1] : (error?.[1]?.trim() || match[1]), code: Number(match[2]) }
          }
        }
        const finished = new RegExp(`(?:^|\\n)${token}_sinfo_ERR_END(?:\\s|$)`).test(text)
        if (finished && (Object.keys(outputs).length === Object.keys(commands).length || result.truncated)) {
          const snapshot = combine(outputs)
          if (result.truncated) {
            snapshot.messages = snapshot.messages.filter(message => message !== 'No LSF or Slurm commands found in the workspace PATH.')
            snapshot.messages.push('Terminal output was truncated; reduce scheduler output and refresh.')
          }
          snapshot.workspace = context.displayName || context.workspaceId
          snapshot.refreshedAt = Date.now()
          return snapshot
        }
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      return { jobs: [], queues: [], messages: ['Scheduler query timed out or was cancelled.'], failed: true }
    } catch (error) {
      return { jobs: [], queues: [], messages: [`Scheduler query failed: ${error instanceof Error ? error.message : String(error)}`], failed: true }
    } finally {
      if (terminalId) await orca.host.call('terminal.close', { terminalId }).catch(() => {})
    }
  })
}
