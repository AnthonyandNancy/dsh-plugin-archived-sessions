/**
 * Low-overhead daily auto-cleanup scheduler.
 *
 * The scheduler never polls: it arms exactly one `setTimeout` for the next
 * configured local `HH:mm`, runs one bounded cleanup pass when that timer
 * fires, and arms the next single timer afterwards. Configuration changes
 * clear and re-arm the pending timer; stopping the owner clears it for good.
 *
 * Deletion is delegated to the owning service (`deleteSession`) so every
 * removed session goes through the same archived-membership, live/running,
 * durable-log, workspace-detach and archive-set sequence as the manual delete
 * Remote. This module only decides *which* sessions are eligible and keeps
 * the run bookkeeping.
 *
 * @module dsh-plugin-archived-sessions/host/auto-cleanup
 */

import type { CleanupAgeDays, CleanupSettings, CleanupSettingsStore } from './cleanup-settings.ts'
import type { ArchiveTimeStore } from './archive-time-store.ts'

const DAY_MS = 86_400_000

/** The maximum delay a Node.js timer accepts before it overflows to 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** One cleanup batch's observable result. */
export interface CleanupRunSummary {
  readonly startedAt: number
  readonly finishedAt: number
  readonly deleted: number
  readonly skipped: number
  readonly failed: number
  readonly errors: readonly string[]
}

export interface CleanupCandidateInput {
  /** Current archive-set membership. */
  readonly archivedSessionIds: readonly string[]
  /** Known `sessionId → archivedAt` timestamps. */
  readonly archivedAt: ReadonlyMap<string, number>
  /** Current instant in epoch milliseconds. */
  readonly now: number
  /** Only sessions archived at least this many days ago are eligible. */
  readonly maxAgeDays: CleanupAgeDays
  /** Whether a session is currently live (resident). */
  readonly isLive: (sessionId: string) => boolean
  /** Whether a session currently has running work. */
  readonly isRunning: (sessionId: string) => boolean
}

/**
 * Compute the next local calendar occurrence of `dailyTime` strictly after
 * `now`. Not a fixed 24-hour addition: days can be 23 or 25 hours around DST,
 * so the date is constructed in local time.
 */
export function nextRunAt(now: number, dailyTime: string): number {
  const [hourText = '0', minuteText = '0'] = dailyTime.split(':')
  const hour = Number(hourText)
  const minute = Number(minuteText)
  const safeHour = Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 0
  const safeMinute = Number.isInteger(minute) && minute >= 0 && minute <= 59 ? minute : 0
  const current = new Date(now)
  const candidate = new Date(
    current.getFullYear(),
    current.getMonth(),
    current.getDate(),
    safeHour,
    safeMinute,
    0,
    0,
  )
  if (candidate.getTime() <= now) {
    // Local month/day arithmetic, not now + 24h, so DST transitions keep the
    // wall-clock time instead of drifting by an hour.
    candidate.setDate(candidate.getDate() + 1)
    candidate.setHours(safeHour, safeMinute, 0, 0)
  }
  return candidate.getTime()
}

/**
 * Whether a session archived at `archivedAt` has reached the max-age
 * threshold at `now`. The boundary is inclusive: exactly N days old is
 * eligible.
 */
export function isExpired(archivedAt: number, now: number, maxAgeDays: number): boolean {
  return now - archivedAt >= maxAgeDays * DAY_MS
}

/**
 * Return archived session ids eligible for one cleanup pass.
 *
 * Rules, in order:
 *   1. still in the authoritative archive set;
 *   2. has a recorded archive timestamp (legacy entries without one are
 *      skipped — never guessed from createdAt/lastActivityAt);
 *   3. timestamp has reached the max-age threshold;
 *   4. not live and not running.
 */
export function selectCandidates(input: CleanupCandidateInput): string[] {
  const archived = new Set(input.archivedSessionIds)
  const candidates: string[] = []
  for (const [sessionId, archivedAt] of input.archivedAt) {
    if (!archived.has(sessionId)) continue
    if (!isExpired(archivedAt, input.now, input.maxAgeDays)) continue
    if (input.isLive(sessionId) || input.isRunning(sessionId)) continue
    candidates.push(sessionId)
  }
  return candidates
}

export interface AutoCleanupSchedulerOptions {
  readonly settings: CleanupSettingsStore
  readonly archiveTimes: ArchiveTimeStore
  readonly archivedSessionIds: () => readonly string[]
  readonly isLive: (sessionId: string) => boolean
  readonly isRunning: (sessionId: string) => boolean
  /** Performs one irreversible delete through the owning service. */
  readonly deleteSession: (sessionId: string) => Promise<void>
  readonly logger?: {
    warn(...args: unknown[]): void
    info?(...args: unknown[]): void
  }
  readonly now?: () => number
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

/**
 * Schedules and runs the daily cleanups. One instance belongs to one
 * ArchivedSessionsService lifecycle.
 */
export class AutoCleanupScheduler {
  private readonly options: AutoCleanupSchedulerOptions
  private readonly now: () => number
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private readonly unsubscribe: () => void
  private timer: unknown
  private timerActive = false
  private started = false
  private stopped = false
  private running: Promise<CleanupRunSummary> | undefined
  private reschedulePending = false
  private lastRunValue: CleanupRunSummary | undefined
  private nextRunAtValue: number | undefined

  constructor(options: AutoCleanupSchedulerOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.clearTimer = options.clearTimer ?? ((handle => clearTimeout(handle as ReturnType<typeof setTimeout>)))
    this.unsubscribe = options.settings.subscribe(() => { this.reschedule() })
  }

  /** The next scheduled run instant, or undefined while disabled/stopped. */
  get nextRunAt(): number | undefined {
    return this.nextRunAtValue
  }

  /** Summary of the latest completed run, if any. */
  get lastRun(): CleanupRunSummary | undefined {
    return this.lastRunValue
  }

  /**
   * Start scheduling from the settings store's current value. Idempotent; a
   * stopped scheduler does not restart.
   */
  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.arm()
  }

  /**
   * Recompute the next trigger after a settings change, or after a manual
   * reschedule. If a batch is in flight, defer arming until it settles so
   * there are never two pending timers or concurrent batches.
   */
  reschedule(): void {
    if (this.stopped) return
    if (this.running !== undefined) {
      this.reschedulePending = true
      return
    }
    this.disarm()
    this.arm()
  }

  /** Cancel the pending timer and prevent future scheduling. */
  stop(): void {
    this.stopped = true
    this.reschedulePending = false
    this.disarm()
    this.unsubscribe()
  }

  /**
   * Run one cleanup pass immediately (timer callback and deterministic tests).
   * Concurrent calls share the same in-flight promise rather than starting a
   * second pass. The stored promise is the one returned to callers, so callers
   * can identity-check it; rescheduling runs in a separate `finally` side
   * effect.
   */
  runNow(): Promise<CleanupRunSummary> {
    if (this.running !== undefined) return this.running
    const run = this.execute()
    this.running = run
    void run.finally(() => {
      if (this.running === run) this.running = undefined
      if (this.stopped) return
      if (this.reschedulePending) {
        this.reschedulePending = false
        this.arm()
      } else if (!this.timerActive) {
        // A timer-triggered pass has no pending timer while it runs. A manual
        // runNow() invoked while a timer is armed leaves that timer in place
        // unless settings changed.
        this.arm()
      }
    })
    return run
  }

  private async execute(): Promise<CleanupRunSummary> {
    const startedAt = this.now()
    const settings = this.options.settings.get()
    if (!settings.enabled) {
      return this.finish({ startedAt, finishedAt: this.now(), deleted: 0, skipped: 0, failed: 0, errors: [] })
    }

    const candidates = selectCandidates({
      archivedSessionIds: this.options.archivedSessionIds(),
      archivedAt: this.options.archiveTimes.entries(),
      now: startedAt,
      maxAgeDays: settings.maxAgeDays,
      isLive: this.options.isLive,
      isRunning: this.options.isRunning,
    })

    let deleted = 0
    let skipped = 0
    let failed = 0
    const errors: string[] = []
    for (const sessionId of candidates) {
      // Re-check immediately before the irreversible call: the session may
      // have become live/running during an earlier candidate's deletion.
      if (this.options.isLive(sessionId) || this.options.isRunning(sessionId)) {
        skipped++
        continue
      }
      try {
        await this.options.deleteSession(sessionId)
        await this.options.archiveTimes.forget(sessionId)
        deleted++
      } catch (error: unknown) {
        failed++
        const message = `"${sessionId}": ${error instanceof Error ? error.message : String(error)}`
        errors.push(message)
        this.options.logger?.warn(`archived-sessions: auto-cleanup failed for ${message}`)
      }
    }
    return this.finish({
      startedAt,
      finishedAt: this.now(),
      deleted,
      skipped,
      failed,
      errors,
    })
  }

  private finish(summary: CleanupRunSummary): CleanupRunSummary {
    this.lastRunValue = summary
    if (summary.deleted > 0 || summary.failed > 0) {
      this.options.logger?.info?.(
        `archived-sessions: auto-cleanup finished: deleted=${summary.deleted} skipped=${summary.skipped} failed=${summary.failed}`,
      )
    }
    return summary
  }

  /** Arm exactly one timer according to the current settings. */
  private arm(): void {
    this.nextRunAtValue = undefined
    if (this.stopped) return
    const settings: CleanupSettings = this.options.settings.get()
    if (!settings.enabled) return
    const now = this.now()
    const target = nextRunAt(now, settings.dailyTime)
    this.nextRunAtValue = target
    const delay = Math.min(Math.max(0, target - now), MAX_TIMER_DELAY_MS)
    this.timerActive = true
    this.timer = this.setTimer(() => {
      this.timerActive = false
      this.timer = undefined
      if (this.stopped) return
      // If the timer fired early (clock change, max-delay clamp), do not run
      // a day early: re-arm for the same target instead.
      if (this.now() < target) {
        this.arm()
        return
      }
      void this.runNow().catch(error => {
        this.options.logger?.warn(`archived-sessions: auto-cleanup run failed: ${String(error)}`)
      })
    }, delay)
  }

  private disarm(): void {
    if (!this.timerActive && this.timer === undefined) return
    const handle = this.timer
    this.timer = undefined
    this.timerActive = false
    if (handle !== undefined) this.clearTimer(handle)
  }
}
