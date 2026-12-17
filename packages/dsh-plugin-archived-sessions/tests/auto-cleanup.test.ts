/**
 * Auto-cleanup scheduler unit tests: daily local-time calculation, max-age
 * boundary, candidate filtering, one-shot timer lifecycle, rescheduling on
 * settings changes, stop cleanup, failure isolation, and no overlapping runs.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CleanupSettingsStore } from '../src/host/cleanup-settings.ts'
import type { CleanupSettings, CleanupSettingsPatch, CleanupSettingsSnapshot, CleanupSettingsUpdateResult } from '../src/host/cleanup-settings.ts'
import { ArchiveTimeStore } from '../src/host/archive-time-store.ts'
import {
  AutoCleanupScheduler,
  isExpired,
  nextRunAt,
  selectCandidates,
} from '../src/host/auto-cleanup.ts'

const DAY_MS = 86_400_000

/** Minimal in-memory settings store implementing the scheduler's read seam. */
class FakeSettings {
  private current: CleanupSettings
  private readonly listeners = new Set<(settings: CleanupSettings) => void>()
  constructor(initial: Partial<CleanupSettings> = {}) {
    this.current = { enabled: false, dailyTime: '03:00', maxAgeDays: 30, ...initial }
  }
  get(): CleanupSettings { return this.current }
  snapshot(): CleanupSettingsSnapshot { return { settings: this.current, persistent: false } }
  isPersistent(): boolean { return false }
  subscribe(listener: (settings: CleanupSettings) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  async update(patch: CleanupSettingsPatch): Promise<CleanupSettingsUpdateResult> {
    const next = { ...this.current, ...patch }
    this.current = next
    for (const listener of this.listeners) listener(next)
    return { ok: true, settings: next }
  }
}

function memoryArchiveTimes(initial: Record<string, number> = {}): ArchiveTimeStore {
  const store = new ArchiveTimeStore({ get: () => undefined, logger: { warn: () => {} } })
  // Seed through the public API without awaiting the microtask-free call? Await in setup must happen before use; tests
  // below use an explicit seeded wrapper instead.
  for (const [id, at] of Object.entries(initial)) void store.recordArchived(id, at)
  return store
}

interface ManualTimer {
  readonly callbacks: (() => void)[]
  readonly delays: number[]
  readonly cleared: unknown[]
  readonly setTimer: (callback: () => void, delayMs: number) => unknown
  readonly clearTimer: (handle: unknown) => void
  fire(index?: number): void
}

function manualTimer(): ManualTimer {
  const callbacks: (() => void)[] = []
  const delays: number[] = []
  const cleared: unknown[] = []
  let nextHandle = 1
  return {
    callbacks,
    delays,
    cleared,
    setTimer(callback, delayMs) {
      const handle = nextHandle++
      callbacks.push(callback)
      delays.push(delayMs)
      return handle
    },
    clearTimer(handle) {
      cleared.push(handle)
    },
    fire(index = callbacks.length - 1) {
      const callback = callbacks[index]
      callbacks[index] = () => {}
      callback?.()
    },
  }
}

test('nextRunAt: same day when the local time is still ahead', () => {
  const now = new Date(2026, 0, 10, 2, 0, 0, 0).getTime()
  const next = nextRunAt(now, '03:00')
  assert.equal(next, new Date(2026, 0, 10, 3, 0, 0, 0).getTime())
})

test('nextRunAt: next day when the local time already passed', () => {
  const now = new Date(2026, 0, 10, 4, 0, 0, 0).getTime()
  const next = nextRunAt(now, '03:00')
  assert.equal(next, new Date(2026, 0, 11, 3, 0, 0, 0).getTime())
})

test('nextRunAt: strictly after now at the exact target instant and across month/year boundaries', () => {
  const now = new Date(2026, 11, 31, 23, 59, 0, 0).getTime()
  assert.equal(
    nextRunAt(now, '23:59'),
    new Date(2027, 0, 1, 23, 59, 0, 0).getTime(),
  )
  assert.equal(
    nextRunAt(now, '00:00'),
    new Date(2027, 0, 1, 0, 0, 0, 0).getTime(),
  )
})

test('isExpired: inclusive threshold boundary', () => {
  const now = 10 * DAY_MS
  assert.equal(isExpired(now - 3 * DAY_MS, now, 3), true)
  assert.equal(isExpired(now - 3 * DAY_MS + 1, now, 3), false)
  assert.equal(isExpired(now - 3 * DAY_MS - 1, now, 3), true)
})

test('selectCandidates: requires archive membership, known timestamp, age threshold, and non-live/non-running', () => {
  const now = 100 * DAY_MS
  const archivedAt = new Map<string, number>([
    ['old', now - 10 * DAY_MS],
    ['fresh', now - 1 * DAY_MS],
    ['live', now - 10 * DAY_MS],
    ['running', now - 10 * DAY_MS],
    ['unarchived', now - 10 * DAY_MS],
  ])
  const candidates = selectCandidates({
    archivedSessionIds: ['old', 'fresh', 'live', 'running', 'legacy-without-time'],
    archivedAt,
    now,
    maxAgeDays: 7,
    isLive: id => id === 'live',
    isRunning: id => id === 'running',
  })
  assert.deepEqual(candidates, ['old'])
})

test('scheduler: disabled settings arm no timer and delete nothing', async () => {
  const timer = manualTimer()
  const settings = new FakeSettings({ enabled: false })
  const times = memoryArchiveTimes()
  const deleted: string[] = []
  const scheduler = new AutoCleanupScheduler({
    settings,
    archiveTimes: times,
    archivedSessionIds: () => ['old'],
    isLive: () => false,
    isRunning: () => false,
    deleteSession: async (id) => { deleted.push(id) },
    now: () => 10 * DAY_MS,
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
  })
  scheduler.start()
  assert.equal(timer.callbacks.length, 0)
  assert.equal(scheduler.nextRunAt, undefined)
  const summary = await scheduler.runNow()
  assert.equal(summary.deleted, 0)
  assert.deepEqual(deleted, [])
  scheduler.stop()
})

test('scheduler: one-shot timer fires once, deletes expired sessions, and schedules next', async () => {
  const timer = manualTimer()
  const nowValue = new Date(2026, 0, 10, 2, 59, 0, 0).getTime()
  let now = nowValue
  const settings = new FakeSettings({ enabled: true, dailyTime: '03:00', maxAgeDays: 7 })
  const times = memoryArchiveTimes()
  await times.recordArchived('old', now - 10 * DAY_MS)
  await times.recordArchived('fresh', now - 1 * DAY_MS)
  const deleted: string[] = []
  const scheduler = new AutoCleanupScheduler({
    settings,
    archiveTimes: times,
    archivedSessionIds: () => ['old', 'fresh'],
    isLive: () => false,
    isRunning: () => false,
    deleteSession: async (id) => { deleted.push(id) },
    now: () => now,
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
  })
  scheduler.start()
  assert.equal(timer.callbacks.length, 1)
  assert.equal(timer.delays[0], 60_000)
  now = new Date(2026, 0, 10, 3, 0, 0, 0).getTime()
  timer.fire(0)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(deleted, ['old'])
  assert.equal(times.get('old'), undefined)
  assert.equal(times.get('fresh') !== undefined, true)
  assert.equal(scheduler.lastRun?.deleted, 1)
  assert.equal(timer.callbacks.length, 2)
  assert.equal(scheduler.nextRunAt, new Date(2026, 0, 11, 3, 0, 0, 0).getTime())
  scheduler.stop()
  assert.equal(timer.cleared.length >= 1, true)
})

test('scheduler: settings update clears the old timer and arms a new one', () => {
  const timer = manualTimer()
  const now = new Date(2026, 0, 10, 1, 0, 0, 0).getTime()
  const settings = new FakeSettings({ enabled: true, dailyTime: '03:00', maxAgeDays: 7 })
  const times = memoryArchiveTimes()
  const scheduler = new AutoCleanupScheduler({
    settings,
    archiveTimes: times,
    archivedSessionIds: () => [],
    isLive: () => false,
    isRunning: () => false,
    deleteSession: async () => {},
    now: () => now,
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
  })
  scheduler.start()
  assert.equal(timer.callbacks.length, 1)
  void settings.update({ dailyTime: '05:00' })
  assert.equal(timer.cleared.length >= 1, true)
  assert.equal(timer.callbacks.length, 2)
  assert.equal(scheduler.nextRunAt, new Date(2026, 0, 10, 5, 0, 0, 0).getTime())
  scheduler.stop()
})

test('scheduler: single in-flight pass; single-session failure does not block others', async () => {
  const settings = new FakeSettings({ enabled: true, dailyTime: '03:00', maxAgeDays: 7 })
  const times = memoryArchiveTimes()
  const now = 100 * DAY_MS
  await times.recordArchived('a', now - 10 * DAY_MS)
  await times.recordArchived('b', now - 10 * DAY_MS)
  const deleted: string[] = []
  let releaseA: (() => void) | undefined
  const scheduler = new AutoCleanupScheduler({
    settings,
    archiveTimes: times,
    archivedSessionIds: () => ['a', 'b'],
    isLive: () => false,
    isRunning: () => false,
    deleteSession: async (id) => {
      if (id === 'a') {
        await new Promise<void>(resolve => { releaseA = resolve })
        throw new Error('boom')
      }
      deleted.push(id)
    },
    now: () => now,
  })
  const first = scheduler.runNow()
  const second = scheduler.runNow()
  assert.equal(first, second)
  releaseA?.()
  const summary = await first
  assert.equal(summary.failed, 1)
  assert.equal(summary.deleted, 1)
  assert.deepEqual(deleted, ['b'])
  assert.ok(times.get('a') !== undefined, 'failed session must keep its timestamp')
  assert.equal(times.get('b'), undefined)
  scheduler.stop()
})

test('scheduler: skips live/running sessions and leaves their timestamps intact', async () => {
  const settings = new FakeSettings({ enabled: true, dailyTime: '03:00', maxAgeDays: 7 })
  const times = memoryArchiveTimes()
  const now = 100 * DAY_MS
  await times.recordArchived('live', now - 10 * DAY_MS)
  await times.recordArchived('run', now - 10 * DAY_MS)
  await times.recordArchived('gone', now - 10 * DAY_MS)
  const deleted: string[] = []
  const scheduler = new AutoCleanupScheduler({
    settings,
    archiveTimes: times,
    archivedSessionIds: () => ['live', 'run', 'gone'],
    isLive: id => id === 'live',
    isRunning: id => id === 'run',
    deleteSession: async (id) => { deleted.push(id) },
    now: () => now,
  })
  const summary = await scheduler.runNow()
  assert.deepEqual(deleted, ['gone'])
  assert.equal(summary.deleted, 1)
  assert.equal(times.get('live') !== undefined, true)
  assert.equal(times.get('run') !== undefined, true)
  scheduler.stop()
})

test('scheduler: stop cancels the pending timer and prevents future runs', async () => {
  const timer = manualTimer()
  const settings = new FakeSettings({ enabled: true, dailyTime: '03:00', maxAgeDays: 7 })
  const times = memoryArchiveTimes()
  let deletes = 0
  const scheduler = new AutoCleanupScheduler({
    settings,
    archiveTimes: times,
    archivedSessionIds: () => [],
    isLive: () => false,
    isRunning: () => false,
    deleteSession: async () => { deletes++ },
    now: () => new Date(2026, 0, 10, 1, 0, 0, 0).getTime(),
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
  })
  scheduler.start()
  scheduler.stop()
  assert.equal(timer.cleared.length, 1)
  scheduler.reschedule()
  assert.equal(timer.callbacks.length, 1)
  await scheduler.runNow()
  assert.equal(deletes, 0)
})

test('cleanup settings: rejects invalid time/days and supports partial updates', async () => {
  const store = new CleanupSettingsStore({ get: () => undefined, logger: { warn: () => {} } })
  await store.open()
  assert.deepEqual(store.get(), { enabled: false, dailyTime: '03:00', maxAgeDays: 30 })
  const badTime = await store.update({ dailyTime: '24:00' })
  assert.equal(badTime.ok, false)
  const badDays = await store.update({ maxAgeDays: 2 })
  assert.equal(badDays.ok, false)
  assert.deepEqual(store.get(), { enabled: false, dailyTime: '03:00', maxAgeDays: 30 })
  const good = await store.update({ enabled: true, maxAgeDays: 7 })
  assert.equal(good.ok, true)
  assert.deepEqual(store.get(), { enabled: true, dailyTime: '03:00', maxAgeDays: 7 })
})
