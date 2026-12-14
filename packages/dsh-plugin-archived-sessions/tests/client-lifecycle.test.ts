/**
 * Structural lifecycle tests for the Client `apply()` control flow.
 *
 * The generated Remote client artifact is unavailable in this checkout, so this
 * test extracts the actual `apply(ctx)` function from source, transpiles only
 * that extracted body, and evaluates it with inert Remote/child stubs. This is
 * deliberately structural: no generated artifact or Web shell is available.
 * Set ARCHIVED_SESSIONS_CLIENT_SOURCE to a temporary source file to run the
 * same harness against a historical source (used for the pre-fix RED run).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const CLIENT_SOURCE_PATH = fileURLToPath(new URL('../src/client/index.ts', import.meta.url))
const CLIENT_SOURCE = process.env.ARCHIVED_SESSIONS_CLIENT_SOURCE
  ? readFileSync(process.env.ARCHIVED_SESSIONS_CLIENT_SOURCE, 'utf8')
  : readFileSync(CLIENT_SOURCE_PATH, 'utf8')

function extractFunctionBody(source: string, signature: string): string {
  const start = source.indexOf(signature)
  assert.notEqual(start, -1, `source signature not found: ${signature}`)
  const open = source.indexOf('{', start + signature.length)
  assert.notEqual(open, -1, `source body not found: ${signature}`)

  let depth = 0
  let quote: string | undefined
  let escaped = false
  let lineComment = false
  let blockComment = false
  for (let index = open; index < source.length; index++) {
    const char = source[index]
    const next = source[index + 1]
    if (lineComment) {
      if (char === '\n') lineComment = false
      continue
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false
        index++
      }
      continue
    }
    if (quote !== undefined) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '/' && next === '/') {
      lineComment = true
      index++
      continue
    }
    if (char === '/' && next === '*') {
      blockComment = true
      index++
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      continue
    }
    if (char === '{') depth++
    else if (char === '}' && --depth === 0) return source.slice(open + 1, index)
  }
  assert.fail(`unterminated source body: ${signature}`)
}

const APPLY_BODY = extractFunctionBody(CLIENT_SOURCE, 'export function apply(ctx: ClientContext): void')
const APPLY_JS = ts.transpileModule(
  `function apply(ctx: unknown): void {${APPLY_BODY}}`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
).outputText

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

function tick(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt++) {
    await Promise.resolve()
    await tick()
  }
  assert.equal(predicate(), true, 'timed out waiting for lifecycle mount continuation')
}

interface LifecycleHarness {
  ctx: {
    effect(callback: () => void | (() => void | Promise<void>)): void
    remote: { $mount(remote: unknown): Promise<() => Promise<void>> }
    plugin(plugin: { inject?: readonly string[] }): { dispose(): Promise<void> }
    locale: { register(...args: unknown[]): () => void }
  }
  cleanups: Array<() => void | Promise<void>>
  pluginCalls: () => number
}

function makeApply(source: string = CLIENT_SOURCE): (ctx: LifecycleHarness['ctx']) => void {
  const body = extractFunctionBody(source, 'export function apply(ctx: ClientContext): void')
  const javascript = ts.transpileModule(
    `function apply(ctx: unknown): void {${body}}`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
  ).outputText
  const factory = new Function(
    'remote',
    'ArchivedSessionsSectionPlugin',
    'NS',
    'zh',
    'en',
    `${javascript}\nreturn apply;`,
  )
  // These stubs replace the source module imports and child implementation.
  return factory(
    { archivedSessions: {} },
    { inject: ['slots', 'locale', 'sessions', 'workspaces', 'remote', 'remote.archivedSessions'] },
    'archived-sessions',
    {},
    {},
  ) as (ctx: LifecycleHarness['ctx']) => void
}

function makeHarness(options: {
  mount: () => Promise<() => Promise<void>>
  childDispose: () => Promise<void>
  plugin?: (plugin: { inject?: readonly string[] }) => { dispose(): Promise<void> }
}): LifecycleHarness {
  const cleanups: Array<() => void | Promise<void>> = []
  let pluginCalls = 0
  const ctx: LifecycleHarness['ctx'] = {
    effect(callback) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    remote: { $mount: options.mount },
    plugin(plugin) {
      pluginCalls++
      return options.plugin?.(plugin) ?? { dispose: options.childDispose }
    },
    locale: { register: () => () => {} },
  }
  return { ctx, cleanups, pluginCalls: () => pluginCalls }
}

function assertSourceInjectContracts(source: string): void {
  assert.match(source, /export const inject = \['slots', 'locale', 'sessions', 'workspaces', 'remote'\]/)
  assert.match(source, /const ArchivedSessionsSectionPlugin = \{[\s\S]*inject: \['slots', 'locale', 'sessions', 'workspaces', 'remote', 'remote\.archivedSessions'\]/)
}

test('successful mount cleanup awaits child disposal before the single Remote disposer', async () => {
  assertSourceInjectContracts(CLIENT_SOURCE)
  const mount = deferred<() => Promise<void>>()
  const childGate = deferred<void>()
  const order: string[] = []
  let remoteCalls = 0
  const harness = makeHarness({
    mount: () => mount.promise,
    childDispose: async () => {
      order.push('child-start')
      await childGate.promise
      order.push('child-end')
    },
  })
  makeApply()(harness.ctx)
  const cleanup = harness.cleanups[1]
  assert.ok(cleanup)

  mount.resolve(async () => { remoteCalls++; order.push('remote') })
  await waitFor(() => harness.pluginCalls() === 1)

  const disposing = cleanup()
  await tick()
  assert.deepEqual(order, ['child-start'])
  assert.equal(remoteCalls, 0)

  childGate.resolve()
  await disposing
  assert.deepEqual(order, ['child-start', 'child-end', 'remote'])
  assert.equal(remoteCalls, 1)
})

test('synchronous child plugin failure rolls back the mounted Remote exactly once', async () => {
  let remoteCalls = 0
  const mount = deferred<() => Promise<void>>()
  const harness = makeHarness({
    mount: () => mount.promise,
    childDispose: async () => {},
    plugin: () => { throw new Error('child plugin failed') },
  })
  makeApply()(harness.ctx)
  const cleanup = harness.cleanups[1]
  assert.ok(cleanup)

  mount.resolve(async () => { remoteCalls++ })
  await tick()
  await tick()
  assert.equal(remoteCalls, 1)

  await cleanup()
  assert.equal(remoteCalls, 1)
})

test('cleanup before mount resolves disposes the late Remote contribution once', async () => {
  let remoteCalls = 0
  const mount = deferred<() => Promise<void>>()
  const harness = makeHarness({
    mount: () => mount.promise,
    childDispose: async () => {},
  })
  makeApply()(harness.ctx)
  const cleanup = harness.cleanups[1]
  assert.ok(cleanup)

  await cleanup()
  mount.resolve(async () => { remoteCalls++ })
  await tick()
  assert.equal(harness.pluginCalls(), 0)
  assert.equal(remoteCalls, 1)
})

// Keep the module level extraction visible to reviewers and fail early if it drifts.
assert.ok(APPLY_JS.includes('ctx.remote.$mount(remote)'))
