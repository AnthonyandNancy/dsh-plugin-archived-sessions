/**
 * ArchiveTimeStore unit tests: optional storage-domain persistence, in-memory
 * degradation, idempotent recording, and tolerant close behavior.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ArchiveTimeStore } from '../src/host/archive-time-store.ts'

interface FakeTable {
  readonly records: Map<string, unknown>
  entries(): IterableIterator<[string, unknown]>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
}

function makeFakeDomain(initial: Record<string, unknown> = {}) {
  const records = new Map<string, unknown>(Object.entries(initial))
  const table: FakeTable = {
    records,
    entries: () => records.entries(),
    async put(key, value) {
      records.set(key, value)
    },
    async delete(key) {
      return records.delete(key)
    },
  }
  let closed = false
  return {
    domain: {
      table: () => table,
      async close() { closed = true },
    },
    records,
    isClosed: () => closed,
  }
}

function contextWith(domain?: unknown): {
  get(name: string): unknown
  logger: { warn(...args: unknown[]): void }
} {
  return {
    get: (name: string) => name === 'storageDomain' && domain !== undefined
      ? { open: async () => domain }
      : undefined,
    logger: { warn: () => {} },
  }
}

test('archive times: no storage domain falls back to memory without failing', async () => {
  const store = new ArchiveTimeStore(contextWith())
  await store.open()
  assert.equal(store.isPersistent(), false)
  assert.equal(store.getCapability(), 'memory')
  assert.equal(store.get('s1'), undefined)
  await store.recordArchived('s1', 1_000)
  assert.equal(store.get('s1'), 1_000)
  await store.forget('s1')
  assert.equal(store.get('s1'), undefined)
})

test('archive times: persisted records load, record is idempotent, forget removes', async () => {
  const fake = makeFakeDomain({ old: { archivedAt: 500 } })
  const store = new ArchiveTimeStore(contextWith(fake.domain))
  await store.open()
  assert.equal(store.isPersistent(), true)
  assert.equal(store.get('old'), 500)

  await store.recordArchived('s1', 1_000)
  await store.recordArchived('s1', 2_000)
  assert.equal(store.get('s1'), 1_000)
  assert.deepEqual(fake.records.get('s1'), { archivedAt: 1_000 })

  await store.forget('s1')
  assert.equal(store.get('s1'), undefined)
  assert.equal(fake.records.has('s1'), false)

  await store.close()
  assert.equal(fake.isClosed(), true)
})

test('archive times: open failure degrades to memory and logs a warning', async () => {
  const warnings: unknown[] = []
  const ctx = {
    get: () => ({ open: async () => { throw new Error('backend missing') } }),
    logger: { warn: (...args: unknown[]) => { warnings.push(args) } },
  }
  const store = new ArchiveTimeStore(ctx)
  await store.open()
  assert.equal(store.isPersistent(), false)
  assert.equal(store.getCapability(), 'memory')
  assert.equal(warnings.length, 1)
})

test('archive times: persistence put failure leaves the timestamp unknown', async () => {
  const fake = makeFakeDomain()
  const table = fake.domain.table()
  const failing = {
    ...table,
    async put() { throw new Error('disk full') },
  }
  const domain = {
    table: () => failing,
    async close() {},
  }
  const store = new ArchiveTimeStore(contextWith(domain))
  await store.open()
  assert.equal(store.isPersistent(), true)
  await store.recordArchived('s1', 1_000)
  assert.equal(store.get('s1'), undefined)
})
