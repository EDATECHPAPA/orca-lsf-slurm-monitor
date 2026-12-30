# LSF & Slurm Monitor

An Orca sidebar panel for jobs in the active Linux workspace, including SSH workspaces. It detects LSF and Slurm independently and shows RUN, PEND, and EXIT jobs, pending reasons, exit hints, and queue or partition summaries. Completed jobs appear under EXIT as well as failed jobs; check the original state for the outcome.

## Install and use

Install this repository as a Git plugin in Orca's Plugins settings, or load a local checkout with `orca plugin dev load /path/to/orca-lsf-slurm-monitor --json`. Orca 1.4.259 or newer is required. Approve the trusted worker and its workspace and terminal access when prompted. Select a Linux workspace, open **LSF & Slurm** in the right sidebar, and use Refresh or the status buttons to filter jobs.

Each refresh opens a temporary terminal in the selected workspace and runs available `bjobs`, `bqueues`, `squeue`, `sacct`, and `sinfo` commands using the terminal's inherited PATH and credentials (including scheduler modules already loaded in the workspace environment). Slurm's live query is scoped to the current user. The terminal is closed after the query. Scheduler configuration and accounting permissions determine which jobs and details are visible. Missing commands and command failures are reported in the panel; a failed refresh keeps the last successful snapshot visible. Queries time out after 20 seconds, and Orca limits terminal output to 2,000 lines; very large clusters may require a narrower site-specific query.

## Development

Run `orca plugin validate . --json`, `orca plugin check . --json`, and `orca plugin test . --json`. Tests use mocked scheduler output and do not require a cluster.
