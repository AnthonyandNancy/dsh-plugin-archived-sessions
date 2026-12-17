/**
 * Auto-cleanup settings model, validation, and optional durable storage.
 *
 * The Settings page edits three values: whether auto cleanup is enabled, a
 * local `HH:mm` daily time, and the maximum archived age (in days) that is
 * eligible for deletion. Defaults are deliberately non-destructive: cleanup
 * stays disabled until the user turns it on.
 *
 * Persistence follows the same capability-probed pattern as
 * {@link ArchiveTimeStore}: use the runtime's optional storage-domain form
 * when present, otherwise stay process-local and report `memory` so the UI
 * never claims a setting survived a restart when it did not.
 *
 * @module dsh-plugin-archived-sessions/host/cleanup-settings
 */

import { z } from 'zod'

/** Supported max-age choices (days). */
export const CLEANUP_AGE_DAYS = [1, 3, 7, 14, 30, 60, 120] as const

export type CleanupAgeDays = typeof CLEANUP_AGE_DAYS[number]

/** Durable auto-cleanup configuration. */
export interface CleanupSettings {
  readonly enabled: boolean
  /** Local 24-hour time, exactly `HH:mm`. */
  readonly dailyTime: string
  /** Only sessions archived at least this many days ago are eligible. */
  readonly maxAgeDays: CleanupAgeDays
}

/** Partial settings update accepted from the Settings page. */
export interface CleanupSettingsPatch {
  readonly enabled?: boolean
  readonly dailyTime?: string
  readonly maxAgeDays?: number
}

export interface CleanupSettingsSnapshot {
  readonly settings: CleanupSettings
  readonly persistent: boolean
}

export type CleanupSettingsUpdateResult =
  | { readonly ok: true; readonly settings: CleanupSettings }
  | { readonly ok: false; readonly code: 'cleanup-settings-invalid'; readonly message: string }

export const DEFAULT_CLEANUP_SETTINGS: CleanupSettings = {
  enabled: false,
  dailyTime: '03:00',
  maxAgeDays: 30,
}

const DAILY_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/u

const cleanupSettingsSchema = z.object({
  enabled: z.boolean(),
  dailyTime: z.string().regex(DAILY_TIME_PATTERN),
  maxAgeDays: z.union([
    z.literal(1),
    z.literal(3),
    z.literal(7),
    z.literal(14),
    z.literal(30),
    z.literal(60),
    z.literal(120),
  ]),
})

export type CleanupSettingsListener = (settings: CleanupSettings) => void

const DOMAIN_NAME = 'archived_sessions_cleanup'
const TABLE_NAME = 'cleanup_settings'
const SETTINGS_KEY = 'default'

/**
 * Structural projection of the DSH storage-domain facility used here. The
 * storage-domain package is never imported, so runtimes without it still load
 * this module.
 */
interface StorageDomainTableLike {
  get(key: string): unknown
  put(key: string, value: CleanupSettings): Promise<void>
}

interface StorageDomainLike {
  table(name: string): StorageDomainTableLike
  close(): Promise<void>
}

interface StorageDomainFacilityLike {
  open(spec: unknown): Promise<StorageDomainLike>
}

interface RuntimeContextLike {
  get?(name: string): unknown
}

interface LoggerLike {
  warn(...args: unknown[]): void
}

const cleanupDomainSpec = {
  name: DOMAIN_NAME,
  version: 1,
  tables: {
    [TABLE_NAME]: { valueSchema: cleanupSettingsSchema },
  },
}

function loggerOf(ctx: unknown): LoggerLike | undefined {
  const logger = (ctx as { logger?: unknown } | null | undefined)?.logger
  if (typeof logger !== 'object' || logger === null) return undefined
  const warn = (logger as { warn?: unknown }).warn
  return typeof warn === 'function' ? logger as LoggerLike : undefined
}

function facilityOf(ctx: unknown): StorageDomainFacilityLike | undefined {
  const get = (ctx as RuntimeContextLike | null | undefined)?.get
  if (typeof get !== 'function') return undefined
  let value: unknown
  try {
    value = get.call(ctx, 'storageDomain')
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  return typeof (value as { open?: unknown }).open === 'function'
    ? value as StorageDomainFacilityLike
    : undefined
}

/** Whether `value` is one of the supported max-age choices. */
export function isCleanupAgeDays(value: unknown): value is CleanupAgeDays {
  return typeof value === 'number' && (CLEANUP_AGE_DAYS as readonly number[]).includes(value)
}

/** Whether `value` is a valid 24-hour `HH:mm` string. */
export function isCleanupDailyTime(value: unknown): value is string {
  return typeof value === 'string' && DAILY_TIME_PATTERN.test(value)
}

/**
 * Validate and normalize a partial settings update over `base`.
 *
 * Unknown/invalid fields reject the whole update so a bad form value can
 * never overwrite the currently persisted valid configuration.
 */
export function normalizeCleanupSettings(
  base: CleanupSettings,
  patch: CleanupSettingsPatch,
): CleanupSettingsUpdateResult {
  if (typeof patch !== 'object' || patch === null) {
    return { ok: false, code: 'cleanup-settings-invalid', message: 'cleanup settings update must be an object' }
  }
  const nextEnabled = patch.enabled === undefined ? base.enabled : patch.enabled
  const nextTime = patch.dailyTime === undefined ? base.dailyTime : patch.dailyTime
  const nextAge = patch.maxAgeDays === undefined ? base.maxAgeDays : patch.maxAgeDays
  if (typeof nextEnabled !== 'boolean') {
    return { ok: false, code: 'cleanup-settings-invalid', message: 'enabled must be a boolean' }
  }
  if (!isCleanupDailyTime(nextTime)) {
    return { ok: false, code: 'cleanup-settings-invalid', message: 'dailyTime must use 24-hour HH:mm format' }
  }
  if (!isCleanupAgeDays(nextAge)) {
    return { ok: false, code: 'cleanup-settings-invalid', message: `maxAgeDays must be one of ${CLEANUP_AGE_DAYS.join('/')}` }
  }
  return {
    ok: true,
    settings: { enabled: nextEnabled, dailyTime: nextTime, maxAgeDays: nextAge },
  }
}

/**
 * Cleanup-settings store over one runtime context.
 *
 * `open()` is awaited by the owning service. Without a storage domain (or if
 * opening fails) the store keeps the active configuration in memory and
 * reports `persistent: false`; every caller still sees one coherent value.
 */
export class CleanupSettingsStore {
  private readonly ctx: unknown
  private readonly logger: LoggerLike | undefined
  private readonly listeners = new Set<CleanupSettingsListener>()
  private current: CleanupSettings = DEFAULT_CLEANUP_SETTINGS
  private table: StorageDomainTableLike | undefined
  private domain: StorageDomainLike | undefined
  private persistent = false

  constructor(ctx: unknown) {
    this.ctx = ctx
    this.logger = loggerOf(ctx)
  }

  /** Whether settings survive a Host restart on this runtime. */
  isPersistent(): boolean {
    return this.persistent
  }

  /** Current in-memory settings. */
  get(): CleanupSettings {
    return this.current
  }

  /** Snapshot for the Remote/UI. */
  snapshot(): CleanupSettingsSnapshot {
    return { settings: this.current, persistent: this.persistent }
  }

  /** Observe accepted settings updates (used by the scheduler to reschedule). */
  subscribe(listener: CleanupSettingsListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Open the optional durable store and load the saved settings if present. */
  async open(): Promise<void> {
    const facility = facilityOf(this.ctx)
    if (facility === undefined) {
      this.persistent = false
      return
    }
    try {
      const domain = await facility.open(cleanupDomainSpec)
      const table = domain.table(TABLE_NAME)
      this.domain = domain
      this.table = table
      this.persistent = true
      const stored = table.get(SETTINGS_KEY)
      if (stored !== undefined) {
        const parsed = cleanupSettingsSchema.safeParse(stored)
        if (parsed.success) {
          this.current = parsed.data
        } else {
          this.warn('archived-sessions: ignoring invalid persisted auto-cleanup settings')
        }
      }
    } catch (error: unknown) {
      this.domain = undefined
      this.table = undefined
      this.persistent = false
      this.warn(`archived-sessions: auto-cleanup settings will not persist across restarts: ${String(error)}`)
    }
  }

  /**
   * Validate and apply a partial update. On invalid input the current settings
   * are untouched and a named failure is returned; on a persistence failure
   * the in-memory value is not changed either, so the UI never reports a
   * setting that a restart would not keep when persistence was expected.
   */
  async update(patch: CleanupSettingsPatch): Promise<CleanupSettingsUpdateResult> {
    const normalized = normalizeCleanupSettings(this.current, patch)
    if (!normalized.ok) return normalized
    if (this.table !== undefined) {
      try {
        await this.table.put(SETTINGS_KEY, normalized.settings)
      } catch (error: unknown) {
        this.warn(`archived-sessions: could not persist auto-cleanup settings: ${String(error)}`)
        throw new Error('auto-cleanup settings could not be saved')
      }
    }
    this.current = normalized.settings
    for (const listener of this.listeners) {
      try {
        listener(this.current)
      } catch (error: unknown) {
        this.warn(`archived-sessions: auto-cleanup settings listener failed: ${String(error)}`)
      }
    }
    return { ok: true, settings: this.current }
  }

  /** Close the optional domain handle; idempotent and failure-tolerant. */
  async close(): Promise<void> {
    const domain = this.domain
    this.domain = undefined
    this.table = undefined
    if (domain === undefined) return
    try {
      await domain.close()
    } catch (error: unknown) {
      this.warn(`archived-sessions: closing auto-cleanup settings domain failed: ${String(error)}`)
    }
  }

  private warn(message: string): void {
    this.logger?.warn(message)
  }
}
