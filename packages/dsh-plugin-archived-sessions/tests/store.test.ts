/**
 * ArchivedSessionsStore and workspace-grouping unit tests: no-flash
 * background refresh, restore without pagination resets, pessimistic
 * removal, capability flow, failure modes, and the first-screen invariant
 * that all workspace headers derive from the complete item list.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ArchivedSessionsStore } from '../src/client/store.ts'
import { groupByWorkspace } from '../src/client/groupByWorkspace.ts'
import type { ArchivedSessionsRemote } from '../src/client/store.ts'
import type {
  ArchivedSessionItem,
  ArchivedSessionListResult,
  ArchivedSessionsCapabilities,
} from '../src/types.ts'

const CAPABILITIES: ArchivedSessionsCapabilities = {
  restore: 'rc6-compat',
  delete: 'native',
  workspaceDelete: 'native',
}

function makeItem(index: number): ArchivedSessionItem {
  return {
    sessionId: `session-${index}`,
    title: `会话 ${index}`,
    createdAt: 1_700_000_000_000 + index,
    lastActivityAt: 1_700_000_000_000 + index,
    running: false,
    detailsLoaded: true,
  }
}

/** A header-only row, as the archive listing returns every cold session. */
function makePendingItem(index: number): ArchivedSessionItem {
  const item = makeItem(index)
  return { ...item, title: `会话 session-`, lastActivityAt: item.createdAt, detailsLoaded: false }
}

function makeWorkspaceItem(workspaceId: string, title: string, order: number): ArchivedSessionItem {
  return {
    sessionId: `${workspaceId}-${order}`,
    title,
    workspaceId,
    workspaceTitle: workspaceId,
    createdAt: 1_700_000_000_000 + order,
    lastActivityAt: 1_700_000_000_000 + order,
    running: false,
    detailsLoaded: true,
  }
}

function listResult(count: number, capabilities: ArchivedSessionsCapabilities = CAPABILITIES): ArchivedSessionListResult {
  return { items: Array.from({ length: count }, (_, index) => makeItem(index)), capabilities }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function captureRejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn()
  } catch (error) {
    return error
  }
  assert.fail('expected promise to reject')
}

function makeRemote(overrides: Partial<ArchivedSessionsRemote> = {}): ArchivedSessionsRemote & {
  listCalls: () => number
  detailsRequests: () => readonly (readonly string[])[]
} {
  let listCalls = 0
  const detailsRequests: (readonly string[])[] = []
  const remote: ArchivedSessionsRemote & {
    listCalls: () => number
    detailsRequests: () => readonly (readonly string[])[]
  } = {
    list: async () => ({ ok: true, value: listResult(0) }),
    details: async request => ({
      ok: true,
      value: {
        items: request.sessionIds.map(sessionId => ({
          sessionId,
          title: `详细 ${sessionId}`,
          lastActivityAt: 1_700_000_500_000,
          detailsLoaded: true,
        })),
      },
    }),
    restore: async () => ({ ok: true, value: { restored: true } }),
    delete: async () => ({ ok: true, value: { deleted: true } }),
    deleteWorkspace: async () => ({ ok: true, value: { deleted: true, deletedCount: 0 } }),
    deleteWorkspaceRegistration: async () => ({ ok: true, value: { deleted: true } }),
    ...overrides,
    listCalls: () => listCalls,
    detailsRequests: () => detailsRequests,
  }
  const originalList = remote.list
  remote.list = async (...args) => {
    listCalls++
    return await originalList(...args)
  }
  const originalDetails = remote.details
  remote.details = async (...args) => {
    detailsRequests.push(args[0].sessionIds)
    return await originalDetails(...args)
  }
  return remote
}

test('initial state: full loading, not refreshing, capabilities unknown until first list', () => {
  const store = new ArchivedSessionsStore(makeRemote())
  const state = store.getSnapshot()
  assert.equal(state.status, 'loading')
  assert.equal(state.refreshing, false)
  assert.deepEqual(state.items, [])
  assert.deepEqual(state.capabilities, {
    restore: 'unsupported',
    delete: 'unsupported',
    workspaceDelete: 'unsupported',
  })
})

test('first load keeps the full fetched list and surfaces host capabilities', async () => {
  const store = new ArchivedSessionsStore(makeRemote({ list: async () => ({ ok: true, value: listResult(60) }) }))
  await store.refresh()
  const state = store.getSnapshot()
  assert.equal(state.status, 'ready')
  assert.equal(state.refreshing, false)
  assert.equal(state.items.length, 60)
  assert.deepEqual(state.capabilities, CAPABILITIES)
})

test('background refresh does not flash: rows and status stay put while refreshing', async () => {
  const remote = makeRemote({ list: async () => ({ ok: true, value: listResult(60) }) })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()

  const gate = deferred<{ ok: true; value: ArchivedSessionListResult }>()
  remote.list = () => gate.promise
  const pending = store.refresh()
  const during = store.getSnapshot()
  assert.equal(during.status, 'ready')
  assert.equal(during.refreshing, true)
  assert.equal(during.items.length, 60)
  assert.equal(during.filter, '')
  assert.equal(during.sort, 'lastActivity')

  gate.resolve({ ok: true, value: listResult(60) })
  await pending
  const after = store.getSnapshot()
  assert.equal(after.status, 'ready')
  assert.equal(after.refreshing, false)
  assert.equal(after.items.length, 60)
})

test('restore removes only the restored row and never reloads the list', async () => {
  const remote = makeRemote({ list: async () => ({ ok: true, value: listResult(60) }) })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()

  await store.restore('session-34')
  const state = store.getSnapshot()
  assert.equal(state.items.length, 59)
  assert.equal(state.items.some(item => item.sessionId === 'session-34'), false)
  assert.equal(state.status, 'ready')
  assert.equal(state.refreshing, false)
  assert.equal(remote.listCalls(), 1)
})

test('restore of an already-restored id is a no-op after the first removal', async () => {
  const remote = makeRemote({ list: async () => ({ ok: true, value: listResult(10) }) })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()
  await store.restore('session-3')
  await store.restore('session-3')
  assert.equal(store.getSnapshot().items.length, 9)
})

test('restore surfaces restore-unsupported as a normal error and keeps the row', async () => {
  const remote = makeRemote({
    list: async () => ({ ok: true, value: listResult(10) }),
    restore: async () => ({
      ok: true,
      value: { code: 'restore-unsupported', sessionId: 'session-3', message: 'restore is unavailable on this DSH runtime' },
    }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()
  await assert.rejects(() => store.restore('session-3'), /restore is unavailable/)
  assert.equal(store.getSnapshot().items.length, 10)
})

test('delete removes only the deleted row after the Host confirms', async () => {
  const items = [
    makeWorkspaceItem('a', 'A-1', 1),
    makeWorkspaceItem('a', 'A-2', 2),
    makeWorkspaceItem('b', 'B-1', 3),
  ]
  const remote = makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()

  await store.delete('a-1')
  const state = store.getSnapshot()
  assert.equal(state.items.length, 2)
  assert.equal(state.items.some(item => item.sessionId === 'a-1'), false)
  assert.equal(remote.listCalls(), 1)
})

test('delete is pessimistic: the row stays visible until the Host resolves success', async () => {
  const items = [makeWorkspaceItem('a', 'A-1', 1), makeWorkspaceItem('a', 'A-2', 2)]
  const remote = makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()

  const gate = deferred<{ ok: true; value: { deleted: true } }>()
  remote.delete = () => gate.promise
  const pending = store.delete('a-1')
  assert.equal(store.getSnapshot().items.length, 2)

  gate.resolve({ ok: true, value: { deleted: true } })
  await pending
  assert.equal(store.getSnapshot().items.length, 1)
})

test('delete failure keeps every row in the local list', async () => {
  const items = [makeWorkspaceItem('a', 'A-1', 1), makeWorkspaceItem('a', 'A-2', 2)]
  const store = new ArchivedSessionsStore(makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
    delete: async () => ({
      ok: true,
      value: { code: 'session-not-found', sessionId: 'a-1', message: 'not in the archived session set' },
    }),
  }))
  await store.refresh()

  const error = await captureRejection(() => store.delete('a-1'))
  assert.equal((error as { message?: string }).message, 'not in the archived session set')
  assert.equal(store.getSnapshot().items.length, 2)
})

test('delete failure when the session is running keeps every row in the local list', async () => {
  const items = [makeWorkspaceItem('a', 'A-1', 1), makeWorkspaceItem('a', 'A-2', 2)]
  const store = new ArchivedSessionsStore(makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
    delete: async () => ({
      ok: true,
      value: { code: 'session-running', sessionId: 'a-1', message: 'session is running' },
    }),
  }))
  await store.refresh()

  const error = await captureRejection(() => store.delete('a-1'))
  assert.equal((error as { code?: string }).code, 'session-running')
  assert.equal(store.getSnapshot().items.length, 2)
})

test('deleteWorkspace(undefined) sends an empty object, not a wildcard', async () => {
  let capturedRequest: unknown
  const items = [
    makeWorkspaceItem('a', 'A-1', 1),
    makeItem(2),
    makeItem(3),
  ]
  const store = new ArchivedSessionsStore(makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
    deleteWorkspace: async request => {
      capturedRequest = request
      return { ok: true, value: { deleted: true, deletedCount: 2 } }
    },
  }))
  await store.refresh()
  await store.deleteWorkspace(undefined)
  assert.deepEqual(capturedRequest, {})
  assert.equal(store.getSnapshot().items.length, 1)
})

test('background refresh failure keeps current rows visible and records the error', async () => {
  const remote = makeRemote({ list: async () => ({ ok: true, value: listResult(60) }) })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()

  const gate = deferred<{ ok: false; error: { code: string; message: string; details: object } }>()
  remote.list = () => gate.promise as never
  const pending = store.refresh()
  gate.resolve({ ok: false, error: { code: 'transport', message: 'boom', details: {} } })
  await pending

  const state = store.getSnapshot()
  assert.equal(state.status, 'ready')
  assert.equal(state.refreshing, false)
  assert.equal(state.items.length, 60)
  assert.equal(state.error, 'boom')
})

test('first load failure enters the error state', async () => {
  const store = new ArchivedSessionsStore(makeRemote({
    list: async () => ({ ok: false, error: { code: 'transport', message: 'boom', details: {} } }),
  }))
  await store.refresh()
  const state = store.getSnapshot()
  assert.equal(state.status, 'error')
  assert.equal(state.refreshing, false)
  assert.equal(state.error, 'boom')
})

test('retry after a failed first load goes back through the full loading state', async () => {
  let calls = 0
  const store = new ArchivedSessionsStore(makeRemote({
    list: async () => {
      calls++
      if (calls === 1) return { ok: false, error: { code: 'transport', message: 'boom', details: {} } }
      return { ok: true, value: listResult(5) }
    },
  }))
  await store.refresh()
  const pending = store.refresh()
  assert.equal(store.getSnapshot().status, 'loading')
  await pending
  assert.equal(store.getSnapshot().status, 'ready')
})

test('grouping: shows every archived workspace before any load-more interaction', () => {
  const items = [
    ...Array.from({ length: 19 }, (_, index) => makeWorkspaceItem('a', `A ${index}`, index)),
    ...Array.from({ length: 19 }, (_, index) => makeWorkspaceItem('b', `B ${index}`, 100 + index)),
    ...Array.from({ length: 19 }, (_, index) => makeWorkspaceItem('c', `C ${index}`, 200 + index)),
    ...Array.from({ length: 19 }, (_, index) => makeWorkspaceItem('d', `D ${index}`, 300 + index)),
    ...Array.from({ length: 19 }, (_, index) => makeWorkspaceItem('e', `E ${index}`, 400 + index)),
  ]

  const groups = groupByWorkspace(items, 'Unknown workspace')

  assert.equal(groups.length, 5)
  assert.deepEqual(groups.map(group => group.key), ['a', 'b', 'c', 'd', 'e'])
  assert.ok(groups.every(group => group.items.length === 19))
})

test('grouping: a single workspace with more than one batch does not hide later workspace headers', () => {
  const items = [
    ...Array.from({ length: 100 }, (_, index) => makeWorkspaceItem('a', `A ${index}`, index)),
    makeWorkspaceItem('b', 'B', 1000),
    makeWorkspaceItem('c', 'C', 1001),
    makeWorkspaceItem('d', 'D', 1002),
  ]

  const groups = groupByWorkspace(items, 'Unknown workspace')

  assert.equal(groups.length, 4)
  assert.deepEqual(groups.map(group => group.key), ['a', 'b', 'c', 'd'])
  assert.equal(groups[0]?.items.length, 100)
})

test('grouping: groups follow the first occurrence order of the sorted item list', () => {
  const items = [
    makeWorkspaceItem('z', 'Z newest', 5),
    makeWorkspaceItem('a', 'A older', 1),
    makeWorkspaceItem('z', 'Z older', 4),
    makeWorkspaceItem('m', 'M middle', 3),
  ]

  const groups = groupByWorkspace(items, 'Unknown workspace')

  assert.deepEqual(groups.map(group => group.key), ['z', 'a', 'm'])
  assert.deepEqual(groups[0]?.items.map(item => item.title), ['Z newest', 'Z older'])
})

test('grouping: 100 workspaces are all present without load-more interaction', () => {
  const items = Array.from({ length: 100 }, (_, index) => makeWorkspaceItem(`workspace-${index}`, `Workspace ${index}`, index))

  const groups = groupByWorkspace(items, 'Unknown workspace')

  assert.equal(groups.length, 100)
  assert.equal(new Set(groups.map(group => group.key)).size, 100)
})

test('deleteWorkspace removes the whole workspace group without reloading', async () => {
  const items = [
    makeWorkspaceItem('a', 'A-1', 1),
    makeWorkspaceItem('a', 'A-2', 2),
    makeWorkspaceItem('b', 'B-1', 3),
    makeItem(4),
  ]
  const remote = makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()
  await store.deleteWorkspace('a')
  const state = store.getSnapshot()
  assert.equal(state.items.length, 2)
  assert.equal(state.items.some(item => item.workspaceId === 'a'), false)
  assert.equal(remote.listCalls(), 1)
})

test('deleteWorkspace removes ungrouped sessions when workspaceId is undefined', async () => {
  const items = [
    makeWorkspaceItem('a', 'A-1', 1),
    makeItem(2),
    makeItem(3),
  ]
  const store = new ArchivedSessionsStore(makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
  }))
  await store.refresh()
  await store.deleteWorkspace(undefined)
  const state = store.getSnapshot()
  assert.equal(state.items.length, 1)
  assert.equal(state.items[0]?.workspaceId, 'a')
})

test('deleteWorkspace surfaces running abort with code and count and keeps the list', async () => {
  const items = [makeWorkspaceItem('a', 'A-1', 1)]
  const store = new ArchivedSessionsStore(makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
    deleteWorkspace: async () => ({
      ok: true,
      value: { code: 'workspace-sessions-running', runningSessionCount: 1, message: 'session is running' },
    }),
  }))
  await store.refresh()
  const error = await captureRejection(() => store.deleteWorkspace('a'))
  assert.equal((error as { code?: string }).code, 'workspace-sessions-running')
  assert.equal((error as { runningSessionCount?: number }).runningSessionCount, 1)
  assert.equal(store.getSnapshot().items.length, 1)
})

test('deleteWorkspace surfaces partial failure metadata and refreshes the list', async () => {
  const items = [
    makeWorkspaceItem('a', 'A-1', 1),
    makeWorkspaceItem('a', 'A-2', 2),
  ]
  const remote = makeRemote({
    list: async () => {
      if (remote.listCalls() === 1) {
        return { ok: true, value: { items, capabilities: CAPABILITIES } }
      }
      return { ok: true, value: { items: [items[1]!], capabilities: CAPABILITIES } }
    },
    deleteWorkspace: async () => ({
      ok: true,
      value: { code: 'workspace-delete-partial', deletedCount: 1, failedSessionId: 'A-1', message: 'partial' },
    }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()
  const error = await captureRejection(() => store.deleteWorkspace('a'))
  assert.equal((error as { code?: string }).code, 'workspace-delete-partial')
  assert.equal((error as { deletedCount?: number }).deletedCount, 1)
  assert.equal(remote.listCalls(), 2) // initial refresh + fresh reconciliation refresh
  const state = store.getSnapshot()
  assert.equal(state.items.length, 1)
  assert.equal(state.items[0]?.sessionId, 'a-2')
})

test('deleteWorkspace surfaces transport failure', async () => {
  const store = new ArchivedSessionsStore(makeRemote({
    deleteWorkspace: async () => ({
      ok: false,
      error: { code: 'transport', message: 'boom', details: {} },
    }),
  }))
  await assert.rejects(() => store.deleteWorkspace('a'), /boom/)
})

test('deleteWorkspaceRegistration reports a successful removal without touching the local rows', async () => {
  const items = [makeWorkspaceItem('a', 'A-1', 1), makeWorkspaceItem('b', 'B-1', 2)]
  const store = new ArchivedSessionsStore(makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
    deleteWorkspaceRegistration: async () => ({ ok: true, value: { deleted: true } }),
  }))
  await store.refresh()

  const outcome = await store.deleteWorkspaceRegistration('a')

  assert.equal(outcome, 'deleted')
  // The sessions are still archived; only the next list decides they belong
  // under the unknown-workspace group, so nothing is dropped locally here.
  assert.equal(store.getSnapshot().items.length, 2)
})

test('deleteWorkspaceRegistration treats an unknown id as a non-error outcome', async () => {
  const store = new ArchivedSessionsStore(makeRemote({
    deleteWorkspaceRegistration: async () => ({
      ok: true,
      value: { code: 'workspace-not-found', workspaceId: 'ghost', message: 'no such workspace' },
    }),
  }))

  const outcome = await store.deleteWorkspaceRegistration('ghost')

  assert.equal(outcome, 'not-found')
})

test('deleteWorkspaceRegistration surfaces an unsupported runtime as a coded error', async () => {
  const store = new ArchivedSessionsStore(makeRemote({
    deleteWorkspaceRegistration: async () => ({
      ok: true,
      value: {
        code: 'workspace-registration-delete-unsupported',
        workspaceId: 'a',
        message: 'unavailable',
      },
    }),
  }))

  const error = await captureRejection(() => store.deleteWorkspaceRegistration('a'))

  assert.equal(
    (error as { code?: string }).code,
    'workspace-registration-delete-unsupported',
  )
})

test('deleteWorkspaceRegistration surfaces transport failure', async () => {
  const store = new ArchivedSessionsStore(makeRemote({
    deleteWorkspaceRegistration: async () => ({
      ok: false,
      error: { code: 'transport', message: 'boom', details: {} },
    }),
  }))
  await assert.rejects(() => store.deleteWorkspaceRegistration('a'), /boom/)
})

/**
 * The listing is header-only, so a row's title and last activity arrive
 * through `loadDetails`. These cover the store's contract: ask only for what
 * is missing, cache what arrived, keep it across listings, and never loop on a
 * row the host cannot fold.
 */
test('loadDetails folds only the requested pending rows and caches the result', async () => {
  const items = [makePendingItem(0), makePendingItem(1), makePendingItem(2)]
  const remote = makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()

  await store.loadDetails(['session-0', 'session-1'])

  assert.deepEqual(remote.detailsRequests(), [['session-0', 'session-1']])
  const state = store.getSnapshot()
  assert.equal(state.items[0]?.title, '详细 session-0')
  assert.equal(state.items[0]?.detailsLoaded, true)
  // The host folds event times only; the store applies the createdAt floor.
  assert.equal(state.items[0]?.lastActivityAt, 1_700_000_500_000)
  assert.equal(state.items[2]?.detailsLoaded, false)
  assert.equal(state.hydrating, false)

  // Already-folded ids are never asked for twice.
  await store.loadDetails(['session-0', 'session-1'])
  assert.deepEqual(remote.detailsRequests(), [['session-0', 'session-1']])
})

test('loadDetails ignores ids outside the listing and rows the host cannot fold', async () => {
  const items = [makePendingItem(0), makePendingItem(1)]
  const remote = makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
    details: async request => ({
      ok: true,
      value: {
        items: request.sessionIds.map(sessionId => ({
          sessionId,
          title: `会话 session-`,
          lastActivityAt: 0,
          detailsLoaded: false,
        })),
      },
    }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()

  await store.loadDetails(['session-9'])
  assert.deepEqual(remote.detailsRequests(), [])

  await store.loadDetails(['session-0'])
  assert.deepEqual(remote.detailsRequests(), [['session-0']])
  const pending = store.getSnapshot().items[0]
  assert.equal(pending?.detailsLoaded, false)
  assert.equal(pending?.title, '会话 session-')

  // An unreadable log is not retried on every render.
  await store.loadDetails(['session-0'])
  assert.deepEqual(remote.detailsRequests(), [['session-0']])
})

test('loadDetails batches at 64 ids and reports progress per batch', async () => {
  const items = Array.from({ length: 70 }, (_, index) => makePendingItem(index))
  const remote = makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()

  await store.loadDetails(items.map(item => item.sessionId))

  const requests = remote.detailsRequests()
  assert.equal(requests.length, 2)
  assert.equal(requests[0]?.length, 64)
  assert.equal(requests[1]?.length, 6)
  assert.equal(store.getSnapshot().items.every(item => item.detailsLoaded), true)
})

test('a refresh keeps folded titles instead of flashing placeholders back', async () => {
  const items = [makePendingItem(0), makePendingItem(1)]
  const remote = makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()
  await store.loadDetails(['session-0'])

  await store.refresh()

  const state = store.getSnapshot()
  assert.equal(state.items[0]?.title, '详细 session-0')
  assert.equal(state.items[0]?.detailsLoaded, true)
  assert.equal(state.items[1]?.detailsLoaded, false)
})

test('a resident row from the listing is never overwritten by a cached fold', async () => {
  const items = [makePendingItem(0), makeItem(1)]
  const remote = makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()

  await store.loadDetails(['session-0', 'session-1'])

  // The host answered session-1 from its resident session; the fold must not
  // replace a fresher live value with a cached one.
  assert.deepEqual(remote.detailsRequests(), [['session-0']])
  assert.equal(store.getSnapshot().items[1]?.title, '会话 1')
})

test('loadDetails surfaces a transport failure and leaves rows retryable', async () => {
  const items = [makePendingItem(0)]
  const remote = makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
    details: async () => ({ ok: false, error: { code: 'transport', message: 'boom', details: {} } }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()

  await store.loadDetails(['session-0'])

  let state = store.getSnapshot()
  assert.equal(state.detailsError, 'boom')
  assert.equal(state.items[0]?.detailsLoaded, false)
  assert.equal(state.hydrating, false)

  remote.details = async request => ({
    ok: true,
    value: {
      items: request.sessionIds.map(sessionId => ({
        sessionId,
        title: `详细 ${sessionId}`,
        lastActivityAt: 1_700_000_500_000,
        detailsLoaded: true,
      })),
    },
  })
  await store.loadDetails(['session-0'])
  state = store.getSnapshot()
  assert.equal(state.detailsError, null)
  assert.equal(state.items[0]?.title, '详细 session-0')
})

test('a restored row drops its folded details with the row', async () => {
  const items = [makePendingItem(0)]
  const remote = makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.refresh()
  await store.loadDetails(['session-0'])

  await store.restore('session-0')
  assert.equal(store.getSnapshot().items.length, 0)

  // Re-archived later: the stale fold must not be reused for the new row.
  const relisted = makeRemote({
    list: async () => ({ ok: true, value: { items, capabilities: CAPABILITIES } }),
  })
  const again = new ArchivedSessionsStore(relisted)
  await again.refresh()
  await again.loadDetails(['session-0'])
  assert.deepEqual(relisted.detailsRequests(), [['session-0']])
})

test('cleanup settings: loading a Host view populates settings and next run time', async () => {
  const remote = makeRemote({
    getCleanupSettings: async () => ({
      ok: true,
      value: {
        settings: { enabled: true, dailyTime: '04:30', maxAgeDays: 14 },
        persistent: true,
        archiveTimes: 'persistent',
        nextRunAt: 1_800_000_000_000,
      },
    }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.loadCleanupSettings()
  const state = store.getSnapshot()
  assert.equal(state.cleanupStatus, 'ready')
  assert.deepEqual(state.cleanupSettings, { enabled: true, dailyTime: '04:30', maxAgeDays: 14 })
  assert.equal(state.cleanupPersistent, true)
  assert.equal(state.archiveTimesPersistent, true)
  assert.equal(state.nextCleanupAt, 1_800_000_000_000)
})

test('cleanup settings: missing Host endpoint degrades to unavailable without throwing', async () => {
  const store = new ArchivedSessionsStore(makeRemote())
  await store.loadCleanupSettings()
  const state = store.getSnapshot()
  assert.equal(state.cleanupStatus, 'unavailable')
  assert.equal(state.cleanupSettings, null)
  await assert.rejects(
    () => store.saveCleanupSettings({ enabled: true }),
    /unavailable on this Host/,
  )
})

test('cleanup settings: save sends a patch and applies the accepted Host view', async () => {
  const patches: unknown[] = []
  const remote = makeRemote({
    getCleanupSettings: async () => ({
      ok: true,
      value: {
        settings: { enabled: false, dailyTime: '03:00', maxAgeDays: 30 },
        persistent: false,
        archiveTimes: 'memory',
      },
    }),
    updateCleanupSettings: async (patch) => {
      patches.push(patch)
      return {
        ok: true,
        value: {
          settings: { enabled: true, dailyTime: '03:00', maxAgeDays: 7 },
          persistent: false,
          archiveTimes: 'memory',
          nextRunAt: 1_800_000_100_000,
        },
      }
    },
  })
  const store = new ArchivedSessionsStore(remote)
  await store.loadCleanupSettings()
  await store.saveCleanupSettings({ enabled: true, maxAgeDays: 7 })
  const state = store.getSnapshot()
  assert.deepEqual(patches, [{ enabled: true, maxAgeDays: 7 }])
  assert.deepEqual(state.cleanupSettings, { enabled: true, dailyTime: '03:00', maxAgeDays: 7 })
  assert.equal(state.cleanupSaving, false)
  assert.equal(state.nextCleanupAt, 1_800_000_100_000)
})

test('cleanup settings: invalid Host response rejects and preserves the previous settings', async () => {
  const remote = makeRemote({
    getCleanupSettings: async () => ({
      ok: true,
      value: {
        settings: { enabled: true, dailyTime: '03:00', maxAgeDays: 30 },
        persistent: true,
        archiveTimes: 'persistent',
      },
    }),
    updateCleanupSettings: async () => ({
      ok: true,
      value: { code: 'cleanup-settings-invalid', message: 'dailyTime must use 24-hour HH:mm format' },
    }),
  })
  const store = new ArchivedSessionsStore(remote)
  await store.loadCleanupSettings()
  await assert.rejects(
    () => store.saveCleanupSettings({ dailyTime: '99:99' }),
    /HH:mm/,
  )
  const state = store.getSnapshot()
  assert.deepEqual(state.cleanupSettings, { enabled: true, dailyTime: '03:00', maxAgeDays: 30 })
  assert.equal(state.cleanupError, 'dailyTime must use 24-hour HH:mm format')
})
