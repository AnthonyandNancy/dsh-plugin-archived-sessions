/**
 * Host-side durable archive timestamps (`sessionId → archivedAt`).
 *
 * `WorkspaceRegistry.archivedSessionIds` records only membership, never when a
 * session entered the archive set. Auto cleanup must not infer that instant
 * from `SessionHeader.createdAt` or a log's last activity: both can be much
 * older than the archive action itself, so an "archive older than N days"
 * rule would delete a session the user archived moments ago.
 *
 * Persistence is deliberately optional and capability-probed. When the
 * running DSH composition provides the storage-domain form, timestamps live in
 * this plugin's own declared domain. Older runtimes without that form fall
 * back to a process-local map and report the degraded capability, so the
 * plugin still starts and no unknown timestamp is ever treated as expired.
 *
 * @module dsh-plugin-archived-sessions/host/archive-time-store
 */

import { z } from 'zod'

export type ArchiveTimeCapability = 'storage-domain' | 'memory'

const DOMAIN_NAME = 'archived_sessions_times'
const TABLE_NAME = 'archive_times'

const archiveTimeRecord = z.object({
  archivedAt: z.number().int().nonnegative(),
})

/**
 * Structural projection of the DSH storage-domain facility used here. The
 * plugin does not import the storage-domain package: the service is reached
 * through the runtime context and every member is probed before use.
 */
interface StorageDomainTableLike {
  entries(): IterableIterator<[string, unknown]>
  put(key: string, value: { archivedAt: number }): Promise<void>
  delete(key: string): Promise<boolean>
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

/**
 * Domain shape consumed by the storage-domain facility's structural `open`.
 * `descriptorOf()` reads the name, version, and table keys; record validation
 * uses the zod schema below.
 */
const archiveTimeDomainSpec = {
  name: DOMAIN_NAME,
  version: 1,
  tables: {
    [TABLE_NAME]: { valueSchema: archiveTimeRecord },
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

/**
 * Archive timestamp store over one runtime context.
 *
 * `open()` is awaited by the owning service before cleanup starts. When no
 * storage domain exists, or opening fails, the store keeps working from an
 * in-memory map and reports `memory`; no bogus timestamps are invented for
 * archive entries that predate the record.
 */
export class ArchiveTimeStore {
  private readonly ctx: unknown
  private readonly logger: LoggerLike | undefined
  private readonly times = new Map<string, number>()
  private table: StorageDomainTableLike | undefined
  private domain: StorageDomainLike | undefined
  private capabilityValue: ArchiveTimeCapability = 'memory'

  constructor(ctx: unknown) {
    this.ctx = ctx
    this.logger = loggerOf(ctx)
  }

  /** Whether timestamps survive a Host restart on this runtime. */
  isPersistent(): boolean {
    return this.capabilityValue === 'storage-domain'
  }

  getCapability(): ArchiveTimeCapability {
    return this.capabilityValue
  }

  /**
   * Open the optional storage domain and fold persisted records into memory.
   * Any failure degrades to the in-memory mode; construction and startup must
   * never fail because a storage form is absent or malformed.
   */
  async open(): Promise<void> {
    const facility = facilityOf(this.ctx)
    if (facility === undefined) {
      this.capabilityValue = 'memory'
      return
    }
    try {
      const domain = await facility.open(archiveTimeDomainSpec)
      const table = domain.table(TABLE_NAME)
      const loaded = new Map<string, number>()
      for (const [sessionId, value] of table.entries()) {
        const parsed = archiveTimeRecord.safeParse(value)
        if (!parsed.success) {
          this.warn(`archived-sessions: ignoring invalid archive timestamp for "${sessionId}"`)
          continue
        }
        loaded.set(sessionId, parsed.data.archivedAt)
      }
      this.domain = domain
      this.table = table
      this.times.clear()
      for (const [sessionId, archivedAt] of loaded) this.times.set(sessionId, archivedAt)
      this.capabilityValue = 'storage-domain'
    } catch (error: unknown) {
      this.table = undefined
      this.domain = undefined
      this.capabilityValue = 'memory'
      this.warn(`archived-sessions: archive timestamps will not persist across restarts: ${String(error)}`)
    }
  }

  /**
   * Record the instant a session entered the archive set. Idempotent: an
   * existing timestamp is kept, and a persistence failure leaves the entry
   * unknown rather than manufacturing a timestamp that later deletes it.
   */
  async recordArchived(sessionId: string, archivedAt: number = Date.now()): Promise<void> {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (!Number.isFinite(archivedAt) || archivedAt < 0) return
    if (this.times.has(sessionId)) return
    if (this.table !== undefined) {
      try {
        await this.table.put(sessionId, { archivedAt })
      } catch (error: unknown) {
        this.warn(`archived-sessions: could not persist archive timestamp for "${sessionId}": ${String(error)}`)
        return
      }
    }
    this.times.set(sessionId, archivedAt)
  }

  /** Drop one session's timestamp (restore, permanent delete, cleanup). */
  async forget(sessionId: string): Promise<void> {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const existed = this.times.delete(sessionId)
    if (this.table === undefined) return
    if (!existed) return
    try {
      await this.table.delete(sessionId)
    } catch (error: unknown) {
      this.warn(`archived-sessions: could not remove archive timestamp for "${sessionId}": ${String(error)}`)
    }
  }

  /** Current timestamp for one session, or `undefined` when unknown. */
  get(sessionId: string): number | undefined {
    return this.times.get(sessionId)
  }

  /** Snapshot of every known timestamp, safe for cleanup candidate filtering. */
  entries(): ReadonlyMap<string, number> {
    return new Map(this.times)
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
      this.warn(`archived-sessions: closing archive timestamp domain failed: ${String(error)}`)
    }
  }

  private warn(message: string): void {
    this.logger?.warn(message)
  }
}
