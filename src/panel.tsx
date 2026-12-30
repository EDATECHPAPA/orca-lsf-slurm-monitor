import { atom, Button, Heading, Input, plugin, read, Row, set, Stack, Text, type PanelContext } from 'orca'
import { retainSnapshot, type RefreshQuery, type Snapshot } from './monitor'
import './protocol'

const snapshot = atom<Snapshot | null>(null)
const filter = atom('filter', 'ALL')
const userFilter = atom('userFilter', '')
const queueFilter = atom('queueFilter', '')
const busy = atom(false)

let requestSeq = 0
let panelSignal: AbortSignal | undefined

function currentQuery(): RefreshQuery | undefined {
  const user = read(userFilter).trim()
  const queue = read(queueFilter).trim()
  if (!user && !queue) return undefined
  return { ...(user ? { user } : {}), ...(queue ? { queue } : {}) }
}

function formatScope(query?: { user: string; queue?: string }): string {
  if (!query) return ''
  const userLabel = query.user === 'me' ? 'current user' : query.user === 'all' ? 'all users' : query.user
  return query.queue ? `Scope: ${userLabel} · Queue: ${query.queue}` : `Scope: ${userLabel}`
}

async function refresh() {
  if (read(busy)) return
  const seq = ++requestSeq
  set(busy, true)
  try {
    const next = await plugin.request('monitor.refresh', currentQuery(), { timeoutMs: 45000, signal: panelSignal })
    if (seq === requestSeq && !panelSignal?.aborted) {
      set(snapshot, retainSnapshot(read(snapshot), next))
    }
  } catch (error) {
    if (seq === requestSeq && !panelSignal?.aborted) {
      const message = error instanceof Error ? error.message : String(error)
      set(snapshot, retainSnapshot(read(snapshot), { jobs: [], queues: [], messages: [message], failed: true }))
    }
  } finally {
    if (seq === requestSeq && !panelSignal?.aborted) set(busy, false)
  }
}

export function setup(ctx: PanelContext) {
  panelSignal = ctx.signal
  void refresh()
  return () => {
    if (panelSignal === ctx.signal) panelSignal = undefined
  }
}

export default function Panel() {
  const data = read(snapshot), selected = read(filter), isBusy = read(busy)
  const scope = formatScope(data?.query)
  return <Stack gap="md">
    <Row justify="between">
      <Heading>Jobs</Heading>
      <Button onPress={refresh} disabled={isBusy}>{isBusy ? 'Refreshing…' : 'Refresh'}</Button>
    </Row>
    <Row gap="xs">
      {['ALL', 'RUN', 'PEND', 'EXIT'].map(x => (
        <Button key={x} variant={selected === x ? undefined : 'ghost'} onPress={() => set(filter, x)}>{x}</Button>
      ))}
    </Row>
    <Row gap="xs">
      <Input
        label="User"
        placeholder="me (or all)"
        value={read(userFilter)}
        disabled={isBusy}
        onChange={value => set(userFilter, value)}
        onSubmit={refresh}
      />
      <Input
        label="Queue"
        placeholder="All queues"
        value={read(queueFilter)}
        disabled={isBusy}
        onChange={value => set(queueFilter, value)}
        onSubmit={refresh}
      />
    </Row>
    {data?.workspace && (
      <Text>{`Workspace: ${data.workspace} · Last refreshed: ${data.refreshedAt ? new Date(data.refreshedAt).toLocaleString() : 'unknown'}`}</Text>
    )}
    {!!scope && <Text muted>{scope}</Text>}
    {!data && <Text>Loading scheduler data…</Text>}
    {data?.messages.map((message, i) => (
      <Text key={String(i)} tone={data.failed ? 'danger' : data.truncated ? 'warning' : undefined}>
        {data.failed ? `Refresh failed: ${message}` : message}
      </Text>
    ))}
    {data && ['RUN', 'PEND', 'EXIT'].filter(x => selected === 'ALL' || selected === x).map(group => {
      const groupJobs = data.jobs.filter(j => j.group === group)
      return <Stack key={group} gap="xs">
        <Heading>{`${group} (${groupJobs.length})`}</Heading>
        {groupJobs.map(j => (
          <Stack key={`${j.scheduler}-${j.id}`} gap="xs">
            <Text>{`${j.scheduler} ${j.id} · ${j.name} · ${j.user} · ${j.queue} · ${j.state}`}</Text>
            {!!j.detail && <Text muted>{j.detail}</Text>}
          </Stack>
        ))}
      </Stack>
    })}
    {data && (
      <Stack gap="xs">
        <Heading>Queues and partitions</Heading>
        <Text>Scheduler · Queue / partition | Status | Jobs / time limit | Pending / nodes | Running / state</Text>
        {data.queues.length ? data.queues.map((q, i) => <Text key={String(i)}>{q}</Text>) : <Text muted>No queue information available.</Text>}
      </Stack>
    )}
  </Stack>
}
