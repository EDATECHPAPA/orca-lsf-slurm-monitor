// Ambient Orca plugin type shims for CI environments without the local Orca desktop CLI.
declare module 'orca' {
  export type OrcaElement = { readonly $$typeof: symbol }
  export type OrcaNode = OrcaElement | string | number | boolean | null | undefined | readonly OrcaNode[]
  export type OrcaComponent<P> = (props: P) => OrcaNode
  export type ReadonlyAtom<T> = { readonly __orcaAtom: T }
  export type Atom<T> = ReadonlyAtom<T> & { readonly __orcaWritable: true }
  export type Disposable = { dispose(): void }
  export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
  export type Gap = 'none' | 'xs' | 'sm' | 'md' | 'lg'
  export type Align = 'start' | 'center' | 'end' | 'stretch'
  export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  export type Size = 'xs' | 'sm' | 'md'
  export type Variant = 'solid' | 'outline' | 'ghost'
  export type Press = () => unknown

  export const Fragment: unique symbol
  export function atom<T>(initial: T): Atom<T>
  export function atom<T>(key: string, initial: T): Atom<T>
  export function read<T>(atom: ReadonlyAtom<T>): T
  export function set<T>(atom: Atom<T>, value: T): void
  export function update<T>(atom: Atom<T>, updater: (previous: T) => T): void

  export type PanelContext = {
    subscriptions: Disposable[]
    signal: AbortSignal
    visible: ReadonlyAtom<boolean>
    panel: { id: string }
  }

  export interface PluginRequests {}
  export type PluginRequestInput<K extends keyof PluginRequests> = PluginRequests[K] extends { input: infer I } ? I : undefined
  export type PluginRequestOutput<K extends keyof PluginRequests> = PluginRequests[K] extends { output: infer O } ? O : null
  export type PluginRequestOptions = { signal?: AbortSignal; timeoutMs?: number }
  export type PluginRequestArgs<K extends keyof PluginRequests> =
    undefined extends PluginRequestInput<K>
      ? [input?: PluginRequestInput<K>, options?: PluginRequestOptions]
      : [input: PluginRequestInput<K>, options?: PluginRequestOptions]

  export const plugin: {
    request<K extends keyof PluginRequests>(name: K, ...args: PluginRequestArgs<K>): Promise<PluginRequestOutput<K>>
  }

  export const Stack: OrcaComponent<{ children?: OrcaNode; gap?: Gap; align?: Align }>
  export const Row: OrcaComponent<{ children?: OrcaNode; gap?: Gap; align?: Align; justify?: 'start' | 'center' | 'end' | 'between'; wrap?: boolean }>
  export const Text: OrcaComponent<{ children?: OrcaNode; tone?: Tone; muted?: boolean; size?: Size; weight?: 'regular' | 'medium' | 'semibold'; truncate?: boolean }>
  export const Heading: OrcaComponent<{ children?: OrcaNode; level?: 1 | 2 | 3 }>
  export const Button: OrcaComponent<{ children?: OrcaNode; variant?: Variant; tone?: Tone; size?: Size; disabled?: boolean; onPress?: Press }>
  export const Input: OrcaComponent<{
    children?: never
    label: string
    labelHidden?: boolean
    value?: string
    defaultValue?: string
    placeholder?: string
    type?: 'text' | 'search' | 'password'
    disabled?: boolean
    onChange?: (value: string) => void
    onSubmit?: (value: string) => void
  }>
}

declare module 'orca/jsx-runtime' {
  import type { OrcaElement, OrcaNode } from 'orca'
  export { Fragment } from 'orca'
  export function jsx(type: unknown, props: object, key?: string | number): OrcaElement
  export function jsxs(type: unknown, props: object, key?: string | number): OrcaElement
  export namespace JSX {
    type Element = OrcaElement
    type ElementType = (props: never) => OrcaNode
    type ElementChildrenAttribute = { children: unknown }
    type IntrinsicAttributes = { key?: string | number }
    type IntrinsicElements = {}
  }
}

declare module 'orca/jsx-dev-runtime' {
  export { Fragment, JSX } from 'orca/jsx-runtime'
}

declare module 'orca/worker' {
  import type { Disposable, PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
  export type HostErrorCode =
    | 'invalid_request'
    | 'invalid_params'
    | 'unknown_method'
    | 'capability_denied'
    | 'consent_required'
    | 'not_permitted'
    | 'rate_limited'
    | 'unavailable'
    | 'action_failed'
    | 'cancelled'
    | 'timeout'
    | 'conflict'
    | 'too_large'
  export type HostCallError = Error & { code: HostErrorCode; retryable: boolean; retryAfterMs?: number }
  export type HostMethods = {
    'workspace.readContext': { params: Record<string, never> | undefined; result: { workspaceId?: string; branch: string; displayName: string; terminals: { id: string; title?: string }[] } | null }
    'terminal.create': { params: { workspaceId: string; title?: string; command?: string }; result: { terminalId: string } }
    'terminal.sendText': { params: { terminalId: string; text: string; enter?: boolean }; result: { accepted: boolean } }
    'terminal.read': { params: { terminalId: string; maxLines?: number }; result: { lines: string[]; truncated: boolean } }
    'terminal.close': { params: { terminalId: string }; result: { closed: true } }
  }
  export type PanelRequestContext = { panel: { id: string; surface: 'panel' | 'editor'; contributionId: string }; signal: AbortSignal }
  export type OrcaWorkerApi = {
    readonly host: {
      call<M extends keyof HostMethods>(method: M, params?: HostMethods[M]['params']): Promise<HostMethods[M]['result']>
      has(method: string): boolean
    }
    readonly panels: {
      handle<K extends keyof PluginRequests>(
        name: K,
        handler: (input: PluginRequestInput<K>, context: PanelRequestContext) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>
      ): Disposable
    }
    log(message: string): void
  }
}

declare module 'orca/testing' {
  import type { OrcaNode, PanelContext, PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
  export type TestElement = {
    type: string
    key: string | undefined
    role: string
    label: string | undefined
    text: string
    props: Readonly<Record<string, unknown>>
    disabled: boolean
    path: string
  }
  export type TestQuery = { type?: string; role?: string; text?: string | RegExp; label?: string | RegExp; testId?: string }
  export type MockRequests = {
    [K in keyof PluginRequests]?:
      | PluginRequestOutput<K>
      | ((input: PluginRequestInput<K>) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>)
  } & Record<string, unknown>
  export type MockHost = { readonly calls: readonly unknown[]; readonly refusals: readonly unknown[] }
  export type HostError = Error & { code: string; retryable: boolean; retryAfterMs?: number }
  export function mockHost(options?: { requests?: MockRequests }): MockHost
  export function hostError(code: string, message?: string, retryAfterMs?: number): HostError
  export type PanelModule = { default?: () => OrcaNode; setup?: (ctx: PanelContext) => void | (() => void) }
  export type TestPanel = {
    readonly host: MockHost
    readonly errors: readonly unknown[]
    readonly warnings: readonly string[]
    readonly refusals: readonly unknown[]
    find(query: TestQuery): TestElement | null
    findAll(query: TestQuery): TestElement[]
    press(target: TestElement | TestQuery): Promise<void>
    type(target: TestElement | TestQuery, text: string, options?: { replace?: boolean; submit?: boolean }): Promise<void>
    unmount(): Promise<void>
  }
  export function mount(target: PanelModule | (() => OrcaNode), options?: { host?: MockHost }): Promise<TestPanel>
  export function test(name: string, fn: () => unknown): Promise<void>
  export function describe(name: string, fn: () => unknown): Promise<void>
  export const assert: {
    (value: unknown, message?: string): asserts value
    ok(value: unknown, message?: string): asserts value
    equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    notEqual(actual: unknown, expected: unknown, message?: string): void
    deepEqual<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    match(value: string, pattern: RegExp, message?: string): void
  }
}
