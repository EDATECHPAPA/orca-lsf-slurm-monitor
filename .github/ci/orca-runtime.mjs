import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

const ELEMENT_SYMBOL = Symbol.for('orca.element')
export const Fragment = Symbol.for('orca.fragment')

const atoms = []
let currentHost = null
let pendingPromises = new Set()

export function atom(keyOrInitial, maybeInitial) {
  const initial = arguments.length >= 2 ? maybeInitial : keyOrInitial
  const entry = { initial, value: initial }
  atoms.push(entry)
  return entry
}

export function read(a) {
  return a.value
}

export function set(a, value) {
  a.value = value
}

export function update(a, fn) {
  a.value = fn(a.value)
}

function makeTag(name) {
  const fn = () => null
  Object.defineProperty(fn, 'name', { value: name })
  return fn
}

export const Stack = makeTag('Stack')
export const Row = makeTag('Row')
export const Text = makeTag('Text')
export const Heading = makeTag('Heading')
export const Button = makeTag('Button')
export const Input = makeTag('Input')

export function jsx(type, props, key) {
  const { children, ...rest } = props || {}
  const childList = children === undefined ? [] : Array.isArray(children) ? children : [children]
  return {
    $$typeof: ELEMENT_SYMBOL,
    type: typeof type === 'function' ? type.name : String(type),
    key: key === undefined ? undefined : String(key),
    props: rest,
    children: childList
  }
}

export const jsxs = jsx
export const jsxDEV = jsx

export const plugin = {
  request(name, input, _options) {
    const handler = currentHost?.requests?.[name]
    const p = Promise.resolve().then(() => {
      if (handler === undefined) throw hostError('unknown_method', `Unhandled request: ${name}`)
      return typeof handler === 'function' ? handler(input) : handler
    })
    pendingPromises.add(p)
    const cleanup = () => pendingPromises.delete(p)
    p.then(cleanup, cleanup)
    return p
  }
}

export function hostError(code, message = code, retryAfterMs) {
  const err = new Error(message)
  err.code = code
  err.retryable = code === 'rate_limited' || code === 'unavailable' || code === 'timeout'
  if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs
  return err
}

export function mockHost(options = {}) {
  return {
    requests: options.requests ?? {},
    calls: [],
    refusals: []
  }
}

function extractText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).filter(Boolean).join(' ')
  return extractText(node.children)
}

function flattenElements(node, path = '0', out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    node.forEach((child, i) => flattenElements(child, `${path}.${i}`, out))
    return out
  }
  if (node.$$typeof === ELEMENT_SYMBOL) {
    const text = extractText(node.children).replace(/\s+/g, ' ').trim()
    out.push({
      type: node.type,
      key: node.key,
      role: node.type.toLowerCase(),
      label: typeof node.props?.label === 'string' ? node.props.label : undefined,
      text,
      props: node.props || {},
      disabled: Boolean(node.props?.disabled),
      path
    })
    flattenElements(node.children, path, out)
  }
  return out
}

function matchesQuery(el, query) {
  if (query.type && el.type !== query.type) return false
  if (query.role && el.role !== query.role) return false
  if (query.testId && el.key !== query.testId) return false
  if (query.label !== undefined) {
    if (el.label === undefined) return false
    if (query.label instanceof RegExp ? !query.label.test(el.label) : el.label !== query.label) return false
  }
  if (query.text !== undefined) {
    if (query.text instanceof RegExp ? !query.text.test(el.text) : el.text !== query.text) return false
  }
  return true
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

async function settlePending() {
  while (pendingPromises.size > 0) {
    await Promise.allSettled([...pendingPromises])
    await flushMicrotasks()
  }
}

export async function mount(target, options = {}) {
  for (const a of atoms) a.value = a.initial
  pendingPromises = new Set()
  const host = options.host ?? mockHost()
  currentHost = host

  const controller = new AbortController()
  const renderFn = typeof target === 'function' ? target : target.default
  let cleanupFn
  if (typeof target === 'object' && typeof target.setup === 'function') {
    cleanupFn = target.setup({
      signal: controller.signal,
      subscriptions: [],
      visible: { value: true },
      panel: { id: 'monitor' }
    })
  }
  await flushMicrotasks()
  await settlePending()

  const elements = () => flattenElements(renderFn())
  const resolveTarget = t => (typeof t?.path === 'string' ? t : view.find(t))

  const view = {
    host,
    errors: [],
    warnings: [],
    refusals: [],
    findAll(query) {
      return elements().filter(el => matchesQuery(el, query))
    },
    find(query) {
      const matches = view.findAll(query)
      return matches.length ? matches[matches.length - 1] : null
    },
    async press(targetQuery) {
      const el = resolveTarget(targetQuery)
      if (!el) throw new Error(`press target not found: ${JSON.stringify(targetQuery)}`)
      if (el.disabled) return
      const res = el.props.onPress?.()
      if (res && typeof res.then === 'function') await res
      await settlePending()
    },
    async type(targetQuery, text, opts = {}) {
      const el = resolveTarget(targetQuery)
      if (!el) throw new Error(`type target not found: ${JSON.stringify(targetQuery)}`)
      const prev = typeof el.props.value === 'string' ? el.props.value : ''
      const next = opts.replace ? text : prev + text
      el.props.onChange?.(next)
      await flushMicrotasks()
      if (opts.submit) {
        const res = el.props.onSubmit?.(next)
        if (res && typeof res.then === 'function') await res
        await settlePending()
      }
    },
    async unmount() {
      controller.abort()
      if (typeof cleanupFn === 'function') cleanupFn()
      if (currentHost === host) currentHost = null
    }
  }
  return view
}

export { assert, describe, test }
