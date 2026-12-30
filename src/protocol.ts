import type { Snapshot } from './monitor'
export {}
declare module 'orca' {
  interface PluginRequests { 'monitor.refresh': { output: Snapshot } }
}
