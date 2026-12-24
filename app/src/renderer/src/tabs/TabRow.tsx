import { memo, useEffect, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react'
import type { TabActivityState } from '../../../shared/tabActivity'
import { useI18n, type LocaleKey } from '../i18n/I18nContext'
import { CloseIcon, DoneIcon, ErrorIcon, WaitingIcon, WorkingIcon } from '../icons'
import { resolveTabLabel, showsPositionNumber, tabSecondaryText, withOrdinal } from './tabLabel'
import { markActivitySeen, useGroupStatus, useTabActivity, useTabContext, useTabTitle } from './tabStores'

/** One stable object from TabRail; every handler takes the row's id so nothing is rebuilt per tab. */
export interface TabRowHandlers {
  onToggleChildren(id: string): void
  onClick(id: string): void
  onDoubleClick(id: string): void
  onClose(id: string): void
  onContextMenu(event: MouseEvent<HTMLDivElement>, id: string): void
  onKeyDown(event: KeyboardEvent<HTMLDivElement>, id: string): void
  onPointerDown(event: PointerEvent<HTMLDivElement>, id: string): void
  onPointerMove(event: PointerEvent<HTMLDivElement>): void
  onPointerUp(event: PointerEvent<HTMLDivElement>): void
  onPointerCancel(event: PointerEvent<HTMLDivElement>): void
  onLostPointerCapture(event: PointerEvent<HTMLDivElement>): void
  onRenameCommit(id: string, raw: string): void
  onRenameCancel(): void
}

export interface TabRowProps {
  activeChild?: boolean
  ownerId?: string
  childCount?: number
  familyKey?: string
  familyMismatch?: boolean
  childrenCollapsed?: boolean
  id: string
  /** Position in the rail: the Ctrl+N hint in the tooltip, and the slot's stand-in when a row has nothing else to show. */
  index: number
  active: boolean
  renaming: boolean
  customTitle?: string
  shellLabel?: string
  /** Set for a member of a group: the group's shown name. Absent = an ungrouped row. */
  groupName?: string
  /** Position among identical labels in its group (1 = plain); only read when `groupName` is set. */
  ordinal?: number
  handlers: TabRowHandlers
}

const STATE_LABEL_KEYS: Partial<Record<TabActivityState, LocaleKey>> = {
  working: 'TabStateWorking',
  waiting: 'TabStateWaiting',
  done: 'TabStateDone',
  error: 'TabStateError',
  exited: 'TabStateExited'
}

/** Fixed-size slot so labels stay aligned whether or not a tab has a status. */
export function ActivitySlot({ state }: { state: TabActivityState }) {
  switch (state) {
    case 'working':
      return <WorkingIcon />
    case 'waiting':
      return <WaitingIcon />
    case 'done':
      return <DoneIcon />
    case 'error':
      return <ErrorIcon />
    case 'exited':
      return <span className="h-1.5 w-1.5 rounded-full bg-fg-tertiary opacity-60" />
    default:
      return null
  }
}

/**
 * One rail row. Props are primitives plus one stable handlers object, and the
 * per-tab title / activity / context come from their own stores, so a change to
 * any of them re-renders this row alone.
 */
export const TabRow = memo(function TabRow({
  id,
  index,
  active,
  renaming,
  customTitle,
  shellLabel,
  groupName,
  ordinal = 1,
  activeChild, ownerId, childCount, childrenCollapsed, familyKey, familyMismatch,
  handlers
}: TabRowProps) {
  const { t } = useI18n()
  const title = useTabTitle(id)
  const context = useTabContext(id)
  const own = useTabActivity(id)?.state ?? 'shell'
  const combined = useGroupStatus(childrenCollapsed && familyKey ? familyKey : '')
  const state = childrenCollapsed && combined !== 'idle' ? combined : own
  const group = groupName === undefined ? undefined : { name: groupName }
  const resolved = resolveTabLabel(
    {
      customTitle,
      title,
      cwd: context?.cwd,
      shellLabel,
      projectRoot: context?.projectRoot,
      tool: context?.tool
    },
    group
  )
  const { source } = resolved
  const label = group ? withOrdinal(resolved.label, ordinal) : resolved.label
  const secondary = familyMismatch ? t('FamilyMismatch') : tabSecondaryText(
    {
      label: resolved.label,
      source,
      projectName: context?.projectName,
      tool: context?.tool
    },
    group
  )
  // Leaving the name as it was shown is not a rename: it must not freeze an automatic label.
  const commitRename = (value: string): void => {
    if (value.trim() === label) handlers.onRenameCancel()
    else handlers.onRenameCommit(id, value)
  }
  const stateKey = STATE_LABEL_KEYS[state]
  const stateLabel = stateKey ? t(stateKey) : undefined
  const tooltip = [label, familyMismatch ? t('FamilyMismatchHelp') : stateLabel, context?.cwd, index < 9 ? `Ctrl+${index + 1}` : undefined]
    .filter(Boolean)
    .join('\n')

  // A finished turn stays "done" until the user is looking at the tab.
  useEffect(() => {
    if (!active || own !== 'done') return
    const markSeen = (): void => markActivitySeen(id)
    if (document.hasFocus()) {
      markSeen()
      return
    }
    window.addEventListener('focus', markSeen, { once: true })
    return () => window.removeEventListener('focus', markSeen)
  }, [active, own, id])

  return (
    <div
      data-tabid={id}
      data-owner={ownerId}
      style={ownerId ? { marginLeft: groupName === undefined ? 44 : 60, cursor: 'pointer' } : undefined}
      role="tab"
      tabIndex={active || activeChild ? 0 : -1}
      aria-selected={active}
      draggable={false}
      title={tooltip}
      className={`group relative flex h-10 cursor-grab select-none items-center rounded-control pl-0.5 pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
        groupName === undefined ? 'mx-3' : 'ml-7 mr-3'
      } ${active ? 'bg-row-selected' : activeChild ? 'bg-row-selected/60' : 'hover:bg-row-hover'}`}
      onClick={() => handlers.onClick(id)}
      onDoubleClick={() => handlers.onDoubleClick(id)}
      onContextMenu={(e) => handlers.onContextMenu(e, id)}
      onDragStart={(e) => e.preventDefault()}
      onPointerDown={(e) => { if (!ownerId) handlers.onPointerDown(e, id) }}
      onPointerMove={handlers.onPointerMove}
      onPointerUp={handlers.onPointerUp}
      onPointerCancel={handlers.onPointerCancel}
      onLostPointerCapture={handlers.onLostPointerCapture}
      onKeyDown={(e) => handlers.onKeyDown(e, id)}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault()
      }}
      onMouseUp={(e) => {
        if (e.button === 1) handlers.onClose(id)
      }}
    >
      {ownerId && <span aria-hidden="true" className="pointer-events-none absolute -left-3 -top-px -bottom-px w-px bg-fg-tertiary opacity-30" />}
      {childCount ? <button type="button" aria-expanded={!childrenCollapsed}
        aria-label={`${label} · ${childCount}`} className={`w-4 shrink-0 ${activeChild ? 'text-accent' : 'text-fg-tertiary hover:text-fg-primary'}`}
        onPointerDown={e => { e.preventDefault(); e.stopPropagation() }} onDoubleClick={e => e.stopPropagation()}
        onClick={e => { e.stopPropagation(); handlers.onToggleChildren(id) }}>
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" style={{ transform: childrenCollapsed ? undefined : 'rotate(90deg)' }}>
          <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button> : null}
      <span className="flex w-2.5 shrink-0 items-center justify-center">
        {active && <span className="h-4 w-[3px] rounded-full bg-accent" />}
      </span>
      <span
        className="flex w-5 shrink-0 items-center justify-center"
        role={stateLabel ? 'img' : undefined}
        aria-label={stateLabel}
      >
        {showsPositionNumber(source, state) ? (
          <span className="text-[11px] tabular-nums text-fg-tertiary">{index + 1}</span>
        ) : (
          <ActivitySlot state={state} />
        )}
      </span>
      {renaming ? (
        <input
          autoFocus
          defaultValue={label}
          aria-label={t('RenameTab')}
          className="min-w-0 flex-1 select-text rounded-control bg-transparent px-1 text-[13px] text-fg-primary outline-none ring-1 ring-accent"
          onFocus={(e) => e.currentTarget.select()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onMouseUp={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Enter') commitRename(e.currentTarget.value)
            else if (e.key === 'Escape') handlers.onRenameCancel()
          }}
          onBlur={(e) => commitRename(e.currentTarget.value)}
        />
      ) : (
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="min-w-0 truncate text-[13px] text-fg-primary">{label}</span>
          {secondary && (
            <span className="min-w-0 max-w-[50%] truncate text-[11px] text-fg-tertiary" style={{ flexShrink: 3 }}>
              {secondary}
            </span>
          )}
        </span>
      )}
      {childrenCollapsed && childCount ? <span className="px-1 text-[11px] tabular-nums text-fg-tertiary">{childCount}</span> : null}
      <button
        type="button"
        aria-label={t('CloseTab')}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-fg-tertiary hover:bg-icon-hover-bg hover:text-icon-hover-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        onClick={(e) => {
          e.stopPropagation()
          handlers.onClose(id)
        }}
      >
        <CloseIcon />
      </button>
    </div>
  )
})
