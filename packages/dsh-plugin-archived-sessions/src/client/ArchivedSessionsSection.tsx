/**
 * Archived Sessions Settings section.
 *
 * Renders the archive manager inside the DSH Settings page: search, sort,
 * workspace grouping, per-project session reveal, restore, and a
 * checkbox-gated permanent delete confirmation. Restore is pessimistic and
 * removes only the restored row after the Host confirms.
 */

import { useSyncExternalStore, useState, useEffect, useMemo, type CSSProperties } from 'react'
import { Button, Input, RiskConfirmation, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ArchivedSessionItem, AutoCleanupAgeDays } from '../types.ts'
import type { ArchivedSessionsStore } from './store.ts'
import type { ArchivedSessionsKey } from './locales.ts'
import { groupByWorkspace, type ArchivedGroup } from './groupByWorkspace.ts'

/** Max-age choices accepted by the Host settings validator. */
const AUTO_CLEANUP_AGE_CHOICES: readonly AutoCleanupAgeDays[] = [1, 3, 7, 14, 30, 60, 120]

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/u

const cleanupCardStyle: CSSProperties = {
  border: '1px solid var(--dsw-alias-divider)',
  borderRadius: '8px',
  padding: '12px 14px',
  marginBottom: '16px',
}

const cleanupRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: '10px',
  marginTop: '10px',
}

const cleanupLabelStyle: CSSProperties = {
  fontSize: '13px',
  color: 'var(--dsw-alias-text-secondary)',
}

const cleanupSelectStyle: CSSProperties = {
  font: 'inherit',
  fontSize: '13px',
  color: 'var(--dsw-alias-text-primary)',
  background: 'transparent',
  border: '1px solid var(--dsw-alias-divider)',
  borderRadius: '6px',
  padding: '4px 8px',
}

export interface ArchivedSessionsSectionProps {
  /** Close the Settings panel (owned by the shell). Kept because the shell supplies it to every section. */
  close: () => void
  /** Store created by the client entry. */
  store: ArchivedSessionsStore
  /** Locale-bound translator for this plugin's namespace. */
  t: (key: ArchivedSessionsKey) => string
}

/** Number of sessions revealed at a time inside one expanded workspace. */
const SESSION_BATCH_SIZE = 20

const rowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '12px',
  padding: '10px 0',
  borderBottom: '1px solid var(--dsw-alias-divider)',
}

const rowMainStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
}

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: '14px',
  fontWeight: 600,
  color: 'var(--dsw-alias-text-primary)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

/** Placeholder bar for a row whose title has not been folded from its log yet. */
const titleSkeletonStyle: CSSProperties = {
  display: 'inline-block',
  width: '140px',
  height: '12px',
  verticalAlign: 'middle',
  borderRadius: '4px',
  background: 'rgba(127, 127, 127, 0.18)',
}

const hintStyle: CSSProperties = {
  margin: '0 0 8px',
  color: 'var(--dsw-alias-text-secondary)',
  fontSize: '13px',
}

const metaStyle: CSSProperties = {
  margin: '2px 0 0',
  fontSize: '12px',
  color: 'var(--dsw-alias-text-secondary)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const toolbarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  marginBottom: '12px',
}

const actionsStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  flexShrink: 0,
}

const stateStyle: CSSProperties = {
  padding: '24px 0',
  textAlign: 'center',
  color: 'var(--dsw-alias-text-secondary)',
  fontSize: '14px',
}

const groupContainerStyle: CSSProperties = {
  borderTop: '1px solid var(--dsw-alias-divider)',
}

const groupHeaderStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: '8px',
  width: '100%',
  padding: '12px 4px',
}

const groupHeaderToggleStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  flex: 1,
  minWidth: 0,
  border: 0,
  background: 'transparent',
  font: 'inherit',
  color: 'inherit',
  cursor: 'pointer',
  textAlign: 'left',
  padding: 0,
}

const groupContentStyle: CSSProperties = {
  paddingLeft: '24px',
  paddingTop: '4px',
  paddingBottom: '6px',
}

const groupHeadingStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  minWidth: 0,
  gap: '8px',
}

const groupTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: '16px',
  lineHeight: '24px',
  fontWeight: 600,
  color: 'var(--dsw-alias-text-primary)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const groupCountStyle: CSSProperties = {
  margin: 0,
  fontSize: '12px',
  color: 'var(--dsw-alias-text-secondary)',
}

export function ArchivedSessionsSection({
  close: _close,
  store,
  t,
}: ArchivedSessionsSectionProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [deleting, setDeleting] = useState<ArchivedSessionItem | null>(null)
  const [deletingWorkspace, setDeletingWorkspace] = useState<ArchivedGroup | null>(null)
  const [removingWorkspace, setRemovingWorkspace] = useState<ArchivedGroup | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionNotice, setActionNotice] = useState<string | null>(null)

  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set())
  const [visibleCounts, setVisibleCounts] = useState<Map<string, number>>(() => new Map())

  // Auto-cleanup form draft. Kept local so background list refreshes never
  // overwrite what the user is editing; it is copied from / synced back to the
  // store only after a Host load or accepted save.
  const [cleanupEnabled, setCleanupEnabled] = useState(false)
  const [cleanupTime, setCleanupTime] = useState('03:00')
  const [cleanupDays, setCleanupDays] = useState<AutoCleanupAgeDays>(30)
  const [cleanupDirty, setCleanupDirty] = useState(false)
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null)
  const [cleanupLocalError, setCleanupLocalError] = useState<string | null>(null)

  useEffect(() => {
    const settings = state.cleanupSettings
    if (settings === null || cleanupDirty) return
    setCleanupEnabled(settings.enabled)
    setCleanupTime(settings.dailyTime)
    setCleanupDays(settings.maxAgeDays)
  }, [state.cleanupSettings, cleanupDirty])

  const handleCleanupSave = (): void => {
    setCleanupNotice(null)
    setCleanupLocalError(null)
    if (!TIME_PATTERN.test(cleanupTime)) {
      setCleanupLocalError(t('autoCleanupInvalidTime'))
      return
    }
    if (!AUTO_CLEANUP_AGE_CHOICES.includes(cleanupDays)) {
      setCleanupLocalError(t('autoCleanupInvalidDays'))
      return
    }
    void (async () => {
      try {
        await store.saveCleanupSettings({
          enabled: cleanupEnabled,
          dailyTime: cleanupTime,
          maxAgeDays: cleanupDays,
        })
        setCleanupDirty(false)
        setCleanupNotice(t('autoCleanupSaved'))
      } catch {
        setCleanupLocalError(t('autoCleanupSaveFailed'))
      }
    })()
  }

  const toggleGroup = (key: string): void => {
    // Do not modify expanded state during search — search temporarily overrides
    // all groups to expanded without touching the user's manual state.
    if (state.filter.trim().length > 0) return
    setExpandedGroups(previous => {
      const next = new Set(previous)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  useEffect(() => {
    void store.refresh()
  }, [store])

  const items = useMemo(() => {
    const query = state.filter.trim().toLowerCase()
    const filtered = query.length === 0
      ? [...state.items]
      : state.items.filter(item =>
        item.title.toLowerCase().includes(query)
        || item.sessionId.toLowerCase().includes(query)
        || (item.workspaceTitle ?? '').toLowerCase().includes(query))
    return filtered.sort((left, right) =>
      state.sort === 'lastActivity'
        ? right.lastActivityAt - left.lastActivityAt
        : right.createdAt - left.createdAt)
  }, [state.items, state.filter, state.sort])

  const groups = useMemo(() => groupByWorkspace(items, t('unknownWorkspace')), [items, t])

  const searching = state.filter.trim().length > 0

  const getVisibleCount = (group: ArchivedGroup): number =>
    visibleCounts.get(group.key) ?? SESSION_BATCH_SIZE

  /**
   * The rows whose titles this store should fold next.
   *
   * The listing is header-only, so a row's title and last activity arrive
   * through `store.loadDetails` for exactly the ids on screen: the visible
   * rows of every expanded group, and — while searching, because the search
   * matches on titles — the complete row set, so a match is not missed just
   * because its group is collapsed. `loadDetails` skips what it already has,
   * so this is safe to recompute on every render.
   */
  const requestedDetails = useMemo(() => {
    if (searching) return state.items.map(item => item.sessionId)
    const ids: string[] = []
    for (const group of groups) {
      if (!expandedGroups.has(group.key)) continue
      for (const item of group.items.slice(0, getVisibleCount(group))) ids.push(item.sessionId)
    }
    return ids
  }, [state.items, groups, searching, expandedGroups, visibleCounts])

  useEffect(() => {
    if (requestedDetails.length === 0) return
    void store.loadDetails(requestedDetails)
  }, [store, requestedDetails])

  const pendingTitles = useMemo(
    () => (searching ? state.items.reduce((count, item) => count + (item.detailsLoaded ? 0 : 1), 0) : 0),
    [searching, state.items],
  )

  const revealMore = (key: string): void => {
    setVisibleCounts(previous => {
      const next = new Map(previous)
      next.set(key, (next.get(key) ?? SESSION_BATCH_SIZE) + SESSION_BATCH_SIZE)
      return next
    })
  }

  const runAction = async (
    id: string,
    endpoint: 'restore' | 'delete',
    action: () => Promise<void>,
  ): Promise<void> => {
    setBusyId(id)
    setActionError(null)
    try {
      await action()
    } catch (error: unknown) {
      // Keep the transport/contract failure available to developers without
      // exposing Typert internals such as SRC fallback policy to end users.
      console.error(`archived-sessions: archivedSessions/${endpoint} failed`, error)
      setActionError(t(endpoint === 'restore' ? 'restoreFailed' : 'deleteFailed'))
    } finally {
      setBusyId(null)
    }
  }

  const handleRestore = (item: ArchivedSessionItem): void => {
    void runAction(item.sessionId, 'restore', () => store.restore(item.sessionId))
  }

  /**
   * How a confirmation dialog names one row: its current title, or the pending
   * label while the title is still being folded from the log — never the
   * id-derived placeholder, and never a stale snapshot from click time.
   */
  const titleOf = (item: ArchivedSessionItem): string => {
    const current = state.items.find(candidate => candidate.sessionId === item.sessionId) ?? item
    return current.detailsLoaded ? current.title : t('titleLoading')
  }

  const handleDelete = (): void => {
    if (deleting === null) return
    const target = deleting
    setDeleting(null)
    setAcknowledged(false)
    void runAction(target.sessionId, 'delete', () => store.delete(target.sessionId))
  }

  const handleDeleteWorkspace = (): void => {
    if (deletingWorkspace === null) return
    const target = deletingWorkspace
    const workspaceKey = target.key === '__ungrouped__' ? undefined : target.key
    setDeletingWorkspace(null)
    setAcknowledged(false)
    setBusyId(`workspace:${target.key}`)
    setActionError(null)
    setActionNotice(null)
    void (async () => {
      try {
        await store.deleteWorkspace(workspaceKey)
      } catch (error: unknown) {
        console.error('archived-sessions: archivedSessions/deleteWorkspace failed', error)
        const code = (error as { code?: string }).code
        if (code === 'workspace-sessions-running') {
          const running = error as { runningSessionCount?: number; sessionId?: string; title?: string }
          const count = running.runningSessionCount
          const name = running.title ?? running.sessionId
          setActionError(
            `${t('deleteWorkspaceRunning')}${count !== undefined ? `（${count}）` : ''}${name !== undefined ? `：${name}` : ''}`,
          )
        } else if (code === 'workspace-delete-partial') {
          const partial = error as { deletedCount?: number; failedSessionId?: string }
          setActionError(
            `${t('deleteWorkspacePartial')}${partial.deletedCount !== undefined ? `（${partial.deletedCount}）` : ''}${partial.failedSessionId !== undefined ? `：${partial.failedSessionId}` : ''}`,
          )
        } else if (code === 'workspace-delete-unsupported') {
          setActionError(t('deleteWorkspaceUnavailable'))
        } else {
          setActionError(t('deleteWorkspaceFailed'))
        }
      } finally {
        setBusyId(null)
      }
    })()
  }

  /**
   * Remove the Workspace registration behind one group.
   *
   * The archived rows are deliberately NOT removed locally: after the
   * registration disappears those sessions are still archived, they simply
   * have no workspace left to map to, so the next list is what decides they
   * belong under 未知工作区. A quiet refresh reconciles that without flashing
   * the page back into a loading state.
   */
  const handleRemoveWorkspaceRegistration = (): void => {
    if (removingWorkspace === null) return
    const target = removingWorkspace
    setRemovingWorkspace(null)
    setAcknowledged(false)
    setActionError(null)
    setActionNotice(null)
    if (target.key === '__ungrouped__') {
      // There is no registration behind the ungrouped group.
      setActionError(t('removeWorkspaceRegistrationNotFound'))
      return
    }
    setBusyId(`workspace:${target.key}`)
    void (async () => {
      try {
        const outcome = await store.deleteWorkspaceRegistration(target.key)
        if (outcome === 'not-found') {
          setActionNotice(t('removeWorkspaceRegistrationNotFound'))
        } else {
          setActionNotice(t('removeWorkspaceRegistrationDone').replace('{title}', target.title))
        }
        await store.refresh()
      } catch (error: unknown) {
        console.error('archived-sessions: archivedSessions/deleteWorkspaceRegistration failed', error)
        const code = (error as { code?: string }).code
        if (code === 'workspace-registration-delete-unsupported') {
          setActionError(t('removeWorkspaceRegistrationUnavailable'))
        } else {
          setActionError(t('removeWorkspaceRegistrationFailed'))
        }
      } finally {
        setBusyId(null)
      }
    })()
  }

  return (
    <div style={{ padding: '0 2px' }}>
      <p style={{ margin: '0 0 16px', color: 'var(--dsw-alias-text-secondary)', fontSize: '13px' }}>
        {t('subtitle')}
      </p>

      <section style={cleanupCardStyle} aria-label={t('autoCleanupTitle')}>
        <h3 style={{ margin: 0, fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-text-primary)' }}>
          {t('autoCleanupTitle')}
        </h3>
        <p style={{ margin: '4px 0 0', color: 'var(--dsw-alias-text-secondary)', fontSize: '12px' }}>
          {t('autoCleanupDescription')}
        </p>
        {state.cleanupStatus === 'unavailable' && (
          <p style={{ margin: '8px 0 0', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' }}>
            {t('autoCleanupUnavailable')}
          </p>
        )}
        {state.cleanupStatus === 'ready' && !state.cleanupPersistent && (
          <p style={{ margin: '8px 0 0', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' }}>
            {t('autoCleanupNotPersistent')}
          </p>
        )}
        {state.cleanupStatus === 'ready' && state.cleanupPersistent && !state.archiveTimesPersistent && (
          <p style={{ margin: '8px 0 0', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' }}>
            {t('autoCleanupArchiveTimesMemory')}
          </p>
        )}
        <div style={cleanupRowStyle}>
          <Switch
            checked={cleanupEnabled}
            onChange={(next) => {
              setCleanupEnabled(next)
              setCleanupDirty(true)
              setCleanupNotice(null)
            }}
            label={t('autoCleanupEnabled')}
            disabled={state.cleanupStatus !== 'ready' || state.cleanupSaving}
          />
          <span style={cleanupLabelStyle}>{t('autoCleanupEnabled')}</span>
        </div>
        <div style={cleanupRowStyle}>
          <label style={cleanupLabelStyle} htmlFor="archived-sessions-cleanup-time">
            {t('autoCleanupTime')}
          </label>
          <Input
            id="archived-sessions-cleanup-time"
            type="time"
            value={cleanupTime}
            disabled={state.cleanupStatus !== 'ready' || state.cleanupSaving}
            onChange={(event) => {
              setCleanupTime(event.currentTarget.value)
              setCleanupDirty(true)
              setCleanupNotice(null)
            }}
            style={{ width: '110px' }}
          />
        </div>
        <div style={cleanupRowStyle}>
          <label style={cleanupLabelStyle} htmlFor="archived-sessions-cleanup-days">
            {t('autoCleanupDays')}
          </label>
          <select
            id="archived-sessions-cleanup-days"
            style={cleanupSelectStyle}
            value={String(cleanupDays)}
            disabled={state.cleanupStatus !== 'ready' || state.cleanupSaving}
            onChange={(event) => {
              setCleanupDays(Number(event.currentTarget.value) as AutoCleanupAgeDays)
              setCleanupDirty(true)
              setCleanupNotice(null)
            }}
          >
            {AUTO_CLEANUP_AGE_CHOICES.map(days => (
              <option key={days} value={String(days)}>{days} {t('autoCleanupDaysUnit')}</option>
            ))}
          </select>
        </div>
        <div style={cleanupRowStyle}>
          <Button
            variant="primary"
            disabled={state.cleanupStatus !== 'ready' || state.cleanupSaving || !cleanupDirty}
            onClick={handleCleanupSave}
          >
            {state.cleanupSaving ? t('autoCleanupSaving') : t('autoCleanupSave')}
          </Button>
          {state.nextCleanupAt !== null && state.cleanupSettings?.enabled === true && (
            <span style={cleanupLabelStyle}>
              {t('autoCleanupNextRun').replace('{time}', formatTime(state.nextCleanupAt))}
            </span>
          )}
          {state.cleanupStatus === 'ready' && (state.nextCleanupAt === null || state.cleanupSettings?.enabled !== true) && (
            <span style={cleanupLabelStyle}>{t('autoCleanupNotScheduled')}</span>
          )}
        </div>
        {!cleanupEnabled && state.cleanupStatus === 'ready' && (
          <p style={{ margin: '8px 0 0', color: 'var(--dsw-alias-text-secondary)', fontSize: '12px' }}>
            {t('autoCleanupDisabledHint')}
          </p>
        )}
        {cleanupLocalError !== null && (
          <p style={{ margin: '8px 0 0', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' }}>
            {cleanupLocalError}
          </p>
        )}
        {cleanupNotice !== null && cleanupLocalError === null && (
          <p style={{ margin: '8px 0 0', color: 'var(--dsw-alias-text-secondary)', fontSize: '12px' }}>
            {cleanupNotice}
          </p>
        )}
        {state.cleanupStatus === 'error' && state.cleanupError !== null && (
          <p style={{ margin: '8px 0 0', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' }}>
            {state.cleanupError}
          </p>
        )}
      </section>

      <div style={toolbarStyle}>
        <div style={{ flex: 1 }}>
          <Input
            placeholder={t('search')}
            value={state.filter}
            onChange={(event) => { store.setFilter(event.currentTarget.value) }}
            style={{ width: '100%' }}
          />
        </div>
        <Button
          variant="outline"
          onClick={() => { store.setSort(state.sort === 'lastActivity' ? 'createdAt' : 'lastActivity') }}
        >
          {state.sort === 'lastActivity' ? t('sortLastActivity') : t('sortCreatedAt')}
        </Button>
      </div>

      {actionError !== null && (
        <p style={{ margin: '0 0 8px', color: 'var(--dsw-alias-state-error-primary)', fontSize: '13px' }}>
          {actionError}
        </p>
      )}

      {actionNotice !== null && (
        <p style={{ margin: '0 0 8px', color: 'var(--dsw-alias-text-secondary)', fontSize: '13px' }}>
          {actionNotice}
        </p>
      )}

      {searching && pendingTitles > 0 && (
        <p style={hintStyle}>
          {t('hydratingTitles')
            .replace('{done}', String(state.items.length - pendingTitles))
            .replace('{count}', String(state.items.length))}
        </p>
      )}

      {state.detailsError !== null && pendingTitles > 0 && (
        <p style={{ ...hintStyle, color: 'var(--dsw-alias-state-error-primary)' }}>{t('detailsFailed')}</p>
      )}

      {state.status === 'loading' && items.length === 0 && (
        <div style={stateStyle}>{t('loading')}</div>
      )}
      {state.status === 'error' && items.length === 0 && (
        <div style={stateStyle}>
          <p style={{ margin: '0 0 8px' }}>{t('error')}</p>
          <Button variant="outline" onClick={() => { void store.refresh() }}>{t('retry')}</Button>
        </div>
      )}
      {state.status === 'ready' && items.length === 0 && (
        <div style={stateStyle}>{t('empty')}</div>
      )}

      {items.length > 0 && groups.map(group => {
        const expanded = searching ? true : expandedGroups.has(group.key)
        const visibleCount = getVisibleCount(group)
        const visibleGroupItems = group.items.slice(0, visibleCount)

        return (
          <section key={group.key} style={groupContainerStyle}>
            <div style={groupHeaderStyle}>
              <button
                type="button"
                aria-expanded={expanded}
                style={groupHeaderToggleStyle}
                onClick={() => { toggleGroup(group.key) }}
              >
                <span style={groupHeadingStyle}>
                  <Chevron expanded={expanded} />
                  <span style={groupTitleStyle}>{group.title}</span>
                </span>
                <span style={groupCountStyle}>
                  {group.items.length} {t('sessionCount')}
                </span>
              </button>
              {!searching && (
                <>
                  <Button
                    variant="ghost"
                    style={{ color: 'var(--dsw-alias-state-error-primary)' }}
                    disabled={
                      busyId === `workspace:${group.key}`
                      || state.capabilities.delete !== 'native'
                    }
                    title={state.capabilities.delete !== 'native' ? t('deleteUnavailable') : undefined}
                    onClick={() => {
                      setDeleting(null)
                      setDeletingWorkspace(group)
                      setAcknowledged(false)
                    }}
                  >
                    {busyId === `workspace:${group.key}` ? t('deletingWorkspace') : t('deleteWorkspace')}
                  </Button>
                  {group.key !== '__ungrouped__' && (
                    <Button
                      variant="ghost"
                      disabled={
                        busyId === `workspace:${group.key}`
                        || state.capabilities.workspaceDelete !== 'native'
                      }
                      title={
                        state.capabilities.workspaceDelete !== 'native'
                          ? t('removeWorkspaceRegistrationUnavailable')
                          : undefined
                      }
                      onClick={() => {
                        setDeletingWorkspace(null)
                        setRemovingWorkspace(group)
                        setAcknowledged(false)
                      }}
                    >
                      {t('removeWorkspaceRegistration')}
                    </Button>
                  )}
                </>
              )}
            </div>
            {expanded && (
              <div style={groupContentStyle}>
                {visibleGroupItems.map(item => (
                  <div key={item.sessionId} style={rowStyle}>
                    <div style={rowMainStyle}>
                      <p style={titleStyle}>
                        {item.detailsLoaded
                          ? item.title
                          : <span style={titleSkeletonStyle} role="status" aria-label={t('titleLoading')} />}
                      </p>
                      <p style={metaStyle}>
                        {item.workspaceTitle ?? t('unknownWorkspace')}
                        {item.running ? ` · ${t('running')}` : ''}
                        {' · '}
                        {state.sort === 'lastActivity' ? t('lastActivity') : t('createdAt')}
                        {' '}
                        {formatTime(state.sort === 'lastActivity' ? item.lastActivityAt : item.createdAt)}
                      </p>
                    </div>
                    <div style={actionsStyle}>
                      <Button
                        variant="outline"
                        disabled={busyId === item.sessionId}
                        onClick={() => { handleRestore(item) }}
                      >
                        {busyId === item.sessionId ? t('restoring') : t('restore')}
                      </Button>
                      <Button
                        variant="ghost"
                        style={{ color: 'var(--dsw-alias-state-error-primary)' }}
                        disabled={
                          busyId === item.sessionId
                          || item.running
                          || state.capabilities.delete !== 'native'
                        }
                        title={state.capabilities.delete !== 'native' ? t('deleteUnavailable') : undefined}
                        onClick={() => {
                          setDeleting(item)
                          setAcknowledged(false)
                        }}
                      >
                        {t('delete')}
                      </Button>
                    </div>
                  </div>
                ))}
                {visibleCount < group.items.length && (
                  <div style={{ textAlign: 'center', padding: '8px 0' }}>
                    <Button variant="ghost" onClick={() => { revealMore(group.key) }}>
                      {t('loadMore')}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </section>
        )
      })}

      {deleting !== null && (
        <RiskConfirmation
          open
          title={t('deleteTitle')}
          description={`${titleOf(deleting)}\n\n${t('deleteDescription')}`}
          acknowledgeLabel={t('deleteAcknowledge')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          confirmLabel={t('confirmDelete')}
          acknowledged={acknowledged}
          onAcknowledgedChange={setAcknowledged}
          onCancel={() => { setDeleting(null); setAcknowledged(false) }}
          onConfirm={() => { handleDelete() }}
        />
      )}

      {deletingWorkspace !== null && (
        <RiskConfirmation
          open
          title={t('deleteWorkspaceTitle')}
          description={
            deletingWorkspace.key === '__ungrouped__'
              ? t('deleteUnknownWorkspaceConfirmBody')
                  .replace('{count}', String(deletingWorkspace.items.length))
              : t('deleteWorkspaceConfirmBody')
                  .replace('{title}', deletingWorkspace.title)
                  .replace('{count}', String(deletingWorkspace.items.length))
          }
          acknowledgeLabel={t('deleteWorkspaceAcknowledge')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          confirmLabel={t('confirmDelete')}
          acknowledged={acknowledged}
          onAcknowledgedChange={setAcknowledged}
          onCancel={() => { setDeletingWorkspace(null); setAcknowledged(false) }}
          onConfirm={() => { handleDeleteWorkspace() }}
        />
      )}

      {removingWorkspace !== null && (
        <RiskConfirmation
          open
          title={t('removeWorkspaceRegistrationTitle')}
          description={t('removeWorkspaceRegistrationDescription')
            .replace('{title}', removingWorkspace.title)}
          acknowledgeLabel={t('removeWorkspaceRegistrationAcknowledge')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          confirmLabel={t('removeWorkspaceRegistration')}
          acknowledged={acknowledged}
          onAcknowledgedChange={setAcknowledged}
          onCancel={() => { setRemovingWorkspace(null); setAcknowledged(false) }}
          onConfirm={() => { handleRemoveWorkspaceRegistration() }}
        />
      )}
    </div>
  )
}

function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      style={{
        transform: expanded ? 'rotate(0deg)' : 'rotate(-90deg)',
        transition: 'transform 120ms ease',
        flexShrink: 0,
      }}
    >
      <path
        d="M5 6L8 9L11 6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function formatTime(value: number): string {
  const date = new Date(value)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
