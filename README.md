# LSF & Slurm Monitor

An Orca sidebar panel for jobs in the active Linux workspace, including SSH workspaces. It detects LSF and Slurm independently and shows RUN, PEND, and EXIT jobs, pending reasons, exit hints, and queue or partition summaries. Completed jobs appear under EXIT as well as failed jobs; check the original state for the outcome.

## Install and use

Install this repository as a Git plugin in Orca's Plugins settings, or load a local checkout with `orca plugin dev load /path/to/orca-lsf-slurm-monitor --json`. Orca 1.4.259 or newer is required. Approve the trusted worker and its workspace and terminal access when prompted. Select a Linux workspace, open **LSF & Slurm** in the right sidebar, and use Refresh, the status buttons, or the **User** and **Queue** filter inputs to narrow jobs.

Each refresh opens a temporary terminal in the selected workspace and runs available `bjobs`, `bqueues`, `squeue`, `sacct`, and `sinfo` commands using the terminal's inherited PATH and credentials (including scheduler modules already loaded in the workspace environment). By default, `bjobs`, `squeue`, and `sacct` are scoped to the current user (`$USER`, falling back to `id -un`); enter `all` or a specific username in the **User** field, or a queue/partition name in the **Queue** field, to change the scope.

To avoid Orca's 2,000-line `terminal.read` scrollback limit on large clusters, scheduler output is staged in a temporary file in the workspace shell. Small responses stream inline in a single read; outputs larger than 1,000 lines are read back in 1,000-line chunks (up to 20,000 lines) before the temporary directory and terminal are cleaned up. Concurrent identical refreshes share a single in-flight query, per-command timeouts prevent one slow accounting daemon from blocking live job status, and timeout or permission errors report the failing phase while keeping the last successful snapshot visible.

## Development

Run `orca plugin validate . --json`, `orca plugin check . --json`, and `orca plugin test . --json`. Tests use mocked scheduler output and do not require a cluster.
