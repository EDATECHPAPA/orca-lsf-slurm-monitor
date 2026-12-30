import { atom, Button, Heading, plugin, read, Row, set, Stack, Text, type PanelContext } from 'orca'
import { retainSnapshot, type Snapshot } from './monitor'
const snapshot = atom<Snapshot | null>(null)
const filter = atom('filter', 'ALL')
const busy = atom(false)
async function refresh() {
  set(busy, true)
  try { set(snapshot, retainSnapshot(read(snapshot), await plugin.request('monitor.refresh', undefined, { timeoutMs: 30000 }))) }
  catch (error) { set(snapshot, retainSnapshot(read(snapshot), { jobs: [], queues: [], messages: [String(error)], failed: true })) }
  finally { set(busy, false) }
}
export function setup(_ctx: PanelContext) { void refresh() }
export default function Panel() {
  const data = read(snapshot), selected = read(filter)
  return <Stack gap="md">
    <Row justify="between"><Heading>Jobs</Heading><Button onPress={refresh} disabled={read(busy)}>Refresh</Button></Row>
    <Row gap="xs">{['ALL', 'RUN', 'PEND', 'EXIT'].map(x => <Button key={x} variant={selected === x ? undefined : 'ghost'} onPress={() => set(filter, x)}>{x}</Button>)}</Row>
    {data?.workspace && <Text>Workspace: {data.workspace} · Last refreshed: {data.refreshedAt ? new Date(data.refreshedAt).toLocaleString() : 'unknown'}</Text>}
    {!data && <Text>Loading scheduler data…</Text>}
    {data?.messages.map((message, i) => <Text key={String(i)}>{data.failed ? `Refresh failed: ${message}` : message}</Text>)}
    {data && ['RUN', 'PEND', 'EXIT'].filter(x => selected === 'ALL' || selected === x).map(group => <Stack key={group} gap="xs">
      <Heading>{group} ({data.jobs.filter(j => j.group === group).length})</Heading>
      {data.jobs.filter(j => j.group === group).map(j => <Stack key={`${j.scheduler}-${j.id}`} gap="xs"><Text>{j.scheduler} {j.id} · {j.name} · {j.user} · {j.queue} · {j.state}</Text>{!!j.detail && <Text muted>{j.detail}</Text>}</Stack>)}
    </Stack>)}
    {data && <Stack gap="xs"><Heading>Queues and partitions</Heading><Text>Scheduler · Queue / partition | Status | Jobs / time limit | Pending / nodes | Running / state</Text>{data.queues.length ? data.queues.map((q, i) => <Text key={String(i)}>{q}</Text>) : <Text muted>No queue information available.</Text>}</Stack>}
  </Stack>
}
