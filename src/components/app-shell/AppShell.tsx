import { useMediaQuery } from '../../lib/use-media-query';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import {
  AlertTriangle,
  AreaChart,
  BarChart3,
  CalendarDays,
  ChevronDown,
  FileCog,
  History,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RotateCw,
  Settings2,
  Upload,
  UsersRound,
  X,
} from 'lucide-react';
import type { Role } from '../../lib/session';
import { useI18n } from '../../lib/use-i18n';
import { TurnosLogo } from '../branding/TurnosLogo';

import './AppShell.css';

const SIDEBAR_STATE_KEY = 'anclora_shiftimport_sidebar_v1';
/** Same breakpoint as the drawer layout in AppShell.css (`@media (max-width: 980px)`). */
const DRAWER_MEDIA_QUERY = '(max-width: 980px)';

export type ShellSection = 'calendar' | 'planner';

export function CalendarToolbar({
  year,
  month,
  shiftCount,
  areaControl,
  employeeControl,
  onNavigate,
  onRefresh,
  isRefreshing = false,
  onOpenStats,
  reconciliationCount = 0,
  onOpenReconciliation,
}: {
  year: number;
  month: number;
  shiftCount?: number;
  areaControl?: ReactNode;
  employeeControl?: ReactNode;
  onNavigate: (delta: number) => void;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  /** Opens the statistics modal (the calendar stays the main surface). */
  onOpenStats?: () => void;
  /** The reconciliation shortcut only exists while something is pending. */
  reconciliationCount?: number;
  onOpenReconciliation?: () => void;
}) {
  const { t, tl } = useI18n();
  const monthNames = tl('calendar.months');
  return (
    <div className="calendar-toolbar" data-testid="calendar-toolbar">
      {/* The section is already named by the active navigation item: the title is kept for assistive tech only. */}
      <h1 className="calendar-toolbar__sr-title">{t('shell.calendar')}</h1>
      {/* Filters grow from the left; a control hidden by role/config simply leaves no slot, so the rest expand. */}
      {(areaControl || employeeControl) && (
        <div className="calendar-toolbar__filters" data-testid="calendar-toolbar-filters">
          {areaControl}
          {employeeControl}
        </div>
      )}
      <div className="calendar-toolbar__controls">
        {onOpenStats && (
          <button
            type="button"
            className="calendar-toolbar__tool-button"
            onClick={onOpenStats}
            aria-label={t('calendarTools.statsAria')}
            title={t('calendarTools.statsAria')}
            data-testid="calendar-stats-button"
          >
            <BarChart3 size={16} aria-hidden="true" />
            <span className="calendar-toolbar__tool-label">{t('calendarTools.statsButton')}</span>
          </button>
        )}
        {onOpenReconciliation && reconciliationCount > 0 && (
          <button
            type="button"
            className="calendar-toolbar__tool-button calendar-toolbar__tool-button--warning"
            onClick={onOpenReconciliation}
            aria-label={t('calendarTools.reconAria', { count: reconciliationCount })}
            title={t('calendarTools.reconTitle', { count: reconciliationCount })}
            data-testid="calendar-reconciliation-button"
          >
            <AlertTriangle size={16} aria-hidden="true" />
            <span className="calendar-toolbar__tool-badge">{reconciliationCount}</span>
          </button>
        )}
        {typeof shiftCount === 'number' && (
          <span className="calendar-toolbar__count" role="status" aria-live="polite">
            {t('calendar.shiftCount', { count: shiftCount })}
          </span>
        )}
        {onRefresh && (
          <button
            type="button"
            className="calendar-toolbar__refresh-button"
            onClick={onRefresh}
            disabled={isRefreshing}
            aria-label={t('calendar.refreshCalendar')}
            title={t('calendar.refreshCalendar')}
            data-testid="calendar-refresh-button"
          >
            <RotateCw size={16} className={isRefreshing ? 'icon-spin' : undefined} aria-hidden="true" />
          </button>
        )}
        <div className="month-navigator" aria-label={t('calendar.monthNavigation')}>
          <button type="button" className="month-nav-button" onClick={() => onNavigate(-1)} aria-label={t('header.previousMonth')}>
            <ChevronDown size={18} aria-hidden="true" style={{ transform: 'rotate(90deg)' }} />
          </button>
          <span className="month-nav-label">{monthNames[month]} {year}</span>
          <button type="button" className="month-nav-button" onClick={() => onNavigate(1)} aria-label={t('header.nextMonth')}>
            <ChevronDown size={18} aria-hidden="true" style={{ transform: 'rotate(-90deg)' }} />
          </button>
        </div>
      </div>
    </div>
  );
}

export interface AppShellProps {
  children: ReactNode;
  role: Role | null;
  userName: string;
  userRole?: string;
  activeSection: ShellSection;
  themeControl: ReactNode;
  languageControl: ReactNode;
  contextContent?: ReactNode;
  contextSummary?: ReactNode;
  hasContext?: boolean;
  onSignIn?: () => void;
  onImport?: () => void;
  onAddShift?: () => void;
  onSelfImport?: () => void;
  onHistoricalAdd?: () => void;
  onRequests?: () => void;
  /** A manager who is also an employee: their own vacation / shift-change requests, separate from the approvals inbox. */
  onMyRequests?: () => void;
  onHistory?: () => void;
  onPlanner?: () => void;
  onApprovals?: () => void;
  onTeam?: () => void;
  onFormatProfiles?: () => void;
  onSettings?: () => void;
  onLogout?: () => void;
  pendingRequestsCount?: number;
}

interface SidebarItemProps {
  label: string;
  icon: ReactNode;
  active?: boolean;
  badge?: number;
  collapsed: boolean;
  onClick?: () => void;
  testId?: string;
}

function SidebarItem({ label, icon, active = false, badge, collapsed, onClick, testId }: SidebarItemProps) {
  return (
    <button
      type="button"
      className={`app-shell__nav-item${active ? ' is-active' : ''}`}
      aria-current={active ? 'page' : undefined}
      aria-label={label}
      title={collapsed ? label : undefined}
      onClick={onClick}
      data-testid={testId}
    >
      <span className="app-shell__nav-icon" aria-hidden="true">{icon}</span>
      <span className="app-shell__nav-label">{label}</span>
      {typeof badge === 'number' && <span className="app-shell__nav-badge" aria-label={`${badge}`}>{badge}</span>}
    </button>
  );
}

function SidebarGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="app-shell__nav-group">
      <p className="app-shell__nav-group-label">{label}</p>
      <div className="app-shell__nav-group-items">{children}</div>
    </div>
  );
}

function UserMenu({
  userName,
  userRole,
  onSignIn,
  onLogout,
  contextSummary,
}: Pick<AppShellProps, 'userName' | 'userRole' | 'onSignIn' | 'onLogout' | 'contextSummary'>) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuItemsRef = useRef<HTMLButtonElement[]>([]);
  const initialFocusIndexRef = useRef(0);

  const focusMenuItem = (index: number) => {
    const items = menuItemsRef.current.filter((item) => item && !item.disabled);
    if (!items.length) return;
    items[(index + items.length) % items.length]?.focus();
  };

  useEffect(() => {
    if (!open) return undefined;
    focusMenuItem(initialFocusIndexRef.current);
    initialFocusIndexRef.current = 0;
    const onPointerDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [open]);

  const closeMenu = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      initialFocusIndexRef.current = event.key === 'ArrowUp' ? -1 : 0;
      setOpen(true);
    }
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = menuItemsRef.current.filter((item) => item && !item.disabled);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      closeMenu();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusMenuItem(index + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusMenuItem(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusMenuItem(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusMenuItem(items.length - 1);
    }
  };

  const displayName = userName.trim() || t('shell.account');
  const initials = displayName.slice(0, 1).toUpperCase();

  return (
    <div className="app-shell__user ac-menu" ref={menuRef} data-placement="bottom-end">
      <button
        ref={triggerRef}
        type="button"
        className="app-shell__user-trigger ac-button ac-button--ghost"
        aria-label={t('shell.userMenu')}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-controls="app-shell-user-menu"
        onClick={() => setOpen((value) => !value)}
        onKeyDown={onTriggerKeyDown}
        data-testid="app-shell-user-menu"
      >
        <span className="app-shell__avatar" aria-hidden="true">{initials}</span>
        <span className="app-shell__user-copy">
          <strong>{displayName}</strong>
          {userRole && <small>{userRole}</small>}
        </span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open && (
        <div id="app-shell-user-menu" className="app-shell__user-menu ac-menu__content" role="menu" aria-label={t('shell.userMenu')} onKeyDown={onMenuKeyDown}>
          {contextSummary && (
            // ≤640px the TopBar keeps only the organization; role and employee stay reachable here (OD-06).
            <div className="app-shell__user-menu-context" role="group" aria-label={t('shell.contextGroup')} data-testid="app-shell-menu-context">
              {contextSummary}
            </div>
          )}
          {onLogout && (
            <button ref={(element) => { if (element) menuItemsRef.current[0] = element; }} className="ac-menu__item" type="button" role="menuitem" onClick={() => { closeMenu(); onLogout(); }}>
              <LogOut size={16} aria-hidden="true" />
              {t('auth.logoutAction')}
            </button>
          )}
          {onSignIn && (
            <button ref={(element) => { if (element) menuItemsRef.current[1] = element; }} className="ac-menu__item" type="button" role="menuitem" onClick={() => { closeMenu(); onSignIn(); }}>
              {t('auth.signIn')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function AppShell({
  children,
  role,
  userName,
  userRole,
  activeSection,
  themeControl,
  languageControl,
  contextContent,
  contextSummary,
  hasContext = Boolean(contextContent || contextSummary),
  onSignIn,
  onImport,
  onAddShift,
  onSelfImport,
  onHistoricalAdd,
  onRequests,
  onMyRequests,
  onHistory,
  onPlanner,
  onApprovals,
  onTeam,
  onFormatProfiles,
  onSettings,
  onLogout,
  pendingRequestsCount,
}: AppShellProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(() => {
    if (typeof window === 'undefined') return true;
    return window.localStorage.getItem(SIDEBAR_STATE_KEY) !== 'collapsed';
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Below the drawer breakpoint the sidebar is a temporary overlay, never the persistent (collapsible) desktop sidebar: its presentation
  // ignores the desktop `expanded` preference (which is neither read nor written by opening/closing the drawer).
  const isDrawerViewport = useMediaQuery(DRAWER_MEDIA_QUERY);
  const sidebarExpanded = isDrawerViewport || expanded;
  const drawerRef = useRef<HTMLElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    window.localStorage.setItem(SIDEBAR_STATE_KEY, expanded ? 'expanded' : 'collapsed');
  }, [expanded]);

  // Leaving the drawer layout (resize / rotation) or navigating elsewhere closes the overlay.
  useEffect(() => { if (!isDrawerViewport) setDrawerOpen(false); }, [isDrawerViewport]);
  useEffect(() => { setDrawerOpen(false); }, [activeSection]);

  useEffect(() => {
    if (!drawerOpen) return undefined;
    const previousFocus = document.activeElement as HTMLElement | null;
    const focusable = () => drawerRef.current?.querySelector<HTMLElement>('button:not([disabled]), a[href]');
    focusable()?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDrawerOpen(false);
        menuTriggerRef.current?.focus();
        return;
      }
      if (event.key !== 'Tab' || !drawerRef.current) return;
      const items = Array.from(drawerRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), a[href]'));
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, [drawerOpen]);

  const closeDrawer = () => setDrawerOpen(false);
  const runAction = (action?: () => void) => {
    closeDrawer();
    action?.();
  };
  const isEmployee = role === 'EMPLOYEE';
  const canManage = role === 'OWNER' || role === 'ADMIN';
  const SidebarElement = drawerOpen ? 'div' : 'aside';

  return (
    <div className={`app-shell${sidebarExpanded ? ' is-expanded' : ' is-collapsed'}${drawerOpen ? ' is-drawer-open' : ''}`} data-testid="app-shell">
      <a className="app-shell__skip-link" href="#main-content">{t('shell.skipToMain')}</a>
      <div className="app-shell__mobile-backdrop ac-drawer-backdrop" aria-hidden="true" hidden={!drawerOpen} onClick={closeDrawer} />
      <SidebarElement
          ref={(element) => { drawerRef.current = element; }}
          className="app-shell__sidebar ac-drawer"
          id="app-shell-sidebar"
          aria-label={t('shell.sidebarLabel')}
          role={drawerOpen ? 'dialog' : undefined}
          aria-modal={drawerOpen ? 'true' : undefined}
          aria-labelledby={drawerOpen ? 'app-shell-drawer-title' : undefined}
          data-testid="app-shell-sidebar"
        >
          <div className="app-shell__brand">
            <TurnosLogo />
            <div className="app-shell__brand-copy">
              <strong id="app-shell-drawer-title">Anclora ShiftImport</strong>
              <span>{t('header.subtitle')}</span>
            </div>
          </div>

          <nav className="app-shell__nav" aria-label={t('shell.navigationLabel')}>
            {/* OPERACIÓN: Calendario, Planificar, Importar, Añadir turno, Solicitudes */}
            <SidebarGroup label={t('shell.operation')}>
              <SidebarItem label={t('shell.calendar')} icon={<CalendarDays size={18} />} active={activeSection === 'calendar'} collapsed={!sidebarExpanded} onClick={() => runAction()} testId="sidebar-calendar" />
              {isEmployee ? (
                <>
                  {onSelfImport && <SidebarItem label={t('employeePortal.importSelf')} icon={<Upload size={18} />} collapsed={!sidebarExpanded} onClick={() => runAction(onSelfImport)} testId="sidebar-self-import" />}
                  {onHistoricalAdd && <SidebarItem label={t('employeePortal.addHistorical')} icon={<Plus size={18} />} collapsed={!sidebarExpanded} onClick={() => runAction(onHistoricalAdd)} testId="sidebar-historical-add" />}
                  {onRequests && <SidebarItem label={t('employeePortal.requests')} icon={<FileCog size={18} />} collapsed={!sidebarExpanded} onClick={() => runAction(onRequests)} testId="sidebar-requests" />}
                </>
              ) : (
                <>
                  {onPlanner && <SidebarItem label={t('planner.navLabel')} icon={<AreaChart size={18} />} active={activeSection === 'planner'} collapsed={!sidebarExpanded} onClick={() => runAction(onPlanner)} testId="sidebar-planner" />}
                  {onImport && <SidebarItem label={t('shell.import')} icon={<Upload size={18} />} collapsed={!sidebarExpanded} onClick={() => runAction(onImport)} testId="sidebar-import" />}
                  {onAddShift && <SidebarItem label={t('shell.addShift')} icon={<Plus size={18} />} collapsed={!sidebarExpanded} onClick={() => runAction(onAddShift)} testId="sidebar-add-shift" />}
                  {(onApprovals || onRequests) && (
                    <SidebarItem
                      label={t('approvalInbox.navLabel')}
                      icon={<FileCog size={18} />}
                      badge={typeof pendingRequestsCount === 'number' && pendingRequestsCount > 0 ? pendingRequestsCount : undefined}
                      collapsed={!sidebarExpanded}
                      onClick={() => runAction(onApprovals || onRequests)}
                      testId="sidebar-approvals"
                    />
                  )}
                  {onMyRequests && <SidebarItem label={t('employeePortal.myRequests')} icon={<FileCog size={18} />} collapsed={!sidebarExpanded} onClick={() => runAction(onMyRequests)} testId="sidebar-my-requests" />}
                </>
              )}
            </SidebarGroup>

            {/* GESTIÓN: Equipo, Historial de importaciones, Formatos aprendidos (hidden from EMPLOYEE) */}
            {!isEmployee && (canManage || onHistory) && (
              <SidebarGroup label={t('shell.management')}>
                {canManage && onTeam && (
                  <SidebarItem
                    label={t('shell.team')}
                    icon={<UsersRound size={18} />}
                    collapsed={!sidebarExpanded}
                    onClick={() => runAction(onTeam)}
                    testId="sidebar-team"
                  />
                )}
                {onHistory && (
                  <SidebarItem
                    label={t('shell.history')}
                    icon={<History size={18} />}
                    collapsed={!sidebarExpanded}
                    onClick={() => runAction(onHistory)}
                    testId="sidebar-history"
                  />
                )}
                {canManage && onFormatProfiles && (
                  <SidebarItem
                    label={t('formatProfiles.manage')}
                    icon={<FileCog size={18} />}
                    collapsed={!sidebarExpanded}
                    onClick={() => runAction(onFormatProfiles)}
                    testId="sidebar-formats"
                  />
                )}
              </SidebarGroup>
            )}

            {/* CONFIGURACIÓN: Ajustes (hidden from EMPLOYEE) */}
            {!isEmployee && canManage && onSettings && (
              <SidebarGroup label={t('shell.configuration')}>
                <SidebarItem
                  label={t('settings.title')}
                  icon={<Settings2 size={18} />}
                  collapsed={!sidebarExpanded}
                  onClick={() => runAction(onSettings)}
                  testId="sidebar-settings"
                />
              </SidebarGroup>
            )}
          </nav>

          {drawerOpen && (
            // Drawer: the control that sits where the desktop collapse/expand toggle is becomes the close button (X).
            <button type="button" className="app-shell__mobile-close" aria-label={t('shell.closeNavigation')} title={t('shell.closeNavigation')} onClick={closeDrawer} data-testid="app-shell-drawer-close">
              <X size={20} aria-hidden="true" />
            </button>
          )}
          {!drawerOpen && !isDrawerViewport && (
            <button
              type="button"
              className="app-shell__collapse"
              onClick={() => setExpanded((value) => !value)}
              aria-expanded={expanded}
              aria-label={expanded ? t('shell.collapseSidebar') : t('shell.expandSidebar')}
              title={expanded ? t('shell.collapseSidebar') : t('shell.expandSidebar')}
              data-testid="sidebar-collapse"
            >
              {expanded ? <PanelLeftClose size={18} aria-hidden="true" /> : <PanelLeftOpen size={18} aria-hidden="true" />}
            </button>
          )}
        </SidebarElement>

      <div className="app-shell__content" aria-hidden={drawerOpen || undefined}>
        <header className="app-shell__topbar">
          <button
            ref={menuTriggerRef}
            type="button"
            className="app-shell__mobile-menu ac-button ac-button--ghost ac-button--icon"
            aria-label={t('shell.openNavigation')}
            aria-haspopup="dialog"
            aria-controls="app-shell-sidebar"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen(true)}
            data-testid="app-shell-mobile-menu"
          >
            <Menu size={20} aria-hidden="true" />
          </button>
          {hasContext && contextSummary && <div className="app-shell__context-topbar"><div className="app-shell__context-summary">{contextSummary}</div></div>}
          <div className="app-shell__topbar-spacer" />
          <div className="app-shell__topbar-controls">
            {!isEmployee && typeof pendingRequestsCount === 'number' && pendingRequestsCount > 0 && (onApprovals || onRequests) && (
              <button
                type="button"
                className="app-shell__topbar-requests"
                onClick={() => runAction(onApprovals || onRequests)}
                title={t('approvalInbox.count', { count: pendingRequestsCount })}
                aria-label={t('approvalInbox.count', { count: pendingRequestsCount })}
                data-testid="topbar-pending-requests"
              >
                <FileCog size={16} aria-hidden="true" />
                <span className="app-shell__topbar-requests-badge">{pendingRequestsCount}</span>
              </button>
            )}
            {themeControl}
            {languageControl}
            <UserMenu userName={userName} userRole={userRole} onSignIn={onSignIn} onLogout={onLogout} contextSummary={hasContext ? contextSummary : undefined} />
          </div>
        </header>

        <main id="main-content" className="app-shell__main" aria-label={t('shell.mainWorkspace')}>
          {hasContext && contextContent && (
            <section className="app-shell__main-context" aria-label={t('shell.context')} data-testid="app-shell-main-context">
              {contextContent}
            </section>
          )}
          {children}
        </main>
      </div>
    </div>
  );
}
