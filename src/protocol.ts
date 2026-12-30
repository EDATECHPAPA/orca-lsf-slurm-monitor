import type { RefreshQuery, Snapshot } from './monitor'
export {}
declare module 'orca' {
  interface PluginRequests {
    'monitor.refresh': { input: RefreshQuery | undefined; output: Snapshot }
  }
}
