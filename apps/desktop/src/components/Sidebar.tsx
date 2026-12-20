import React from 'react';
import { Icon } from './Icon';
import { useAppState, useDispatch } from '../state/store';
import type { Page } from '../types';
import { allTasks } from '../lib/domain';
import { fetchTelegramUnread } from '../lib/api';

const NAV: Array<{ g: string; items: Array<[Page, string, string]> }> = [
  { g: 'Workspace', items: [['dashboard', 'Dashboard', 'grid']] },
  {
    g: 'Automation',
    items: [
      ['extract', 'Invoice Extraction', 'scan'],
      ['extraction-review', 'Data Extraction Review', 'table'],
      ['whatsapp', 'Client Inbox', 'chat'],
      ['files', 'Client Folders', 'folder'],
      ['deadlines', 'Deadlines', 'cal'],
      ['generate', 'File Generator', 'spark'],
    ],
  },
  {
    g: 'Practice',
    items: [
      ['clients', 'Clients', 'users'],
      ['subscriptions', 'Subscriptions', 'spark'],
      ['settings', 'Settings', 'sliders'],
    ],
  },
];

export function Sidebar() {
  const s = useAppState();
  const dispatch = useDispatch();
  const collapsed = s.sidebarCollapsed;
  const [unreadChatTotal, setUnreadChatTotal] = React.useState(0);
  const [unreadRefreshFailed, setUnreadRefreshFailed] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    async function loadUnread() {
      try {
        const summary = await fetchTelegramUnread();
        if (active) {
          setUnreadChatTotal(summary.total);
          setUnreadRefreshFailed(false);
        }
      } catch (error) {
        if (active) setUnreadRefreshFailed(true);
        console.warn('Failed to refresh unread Telegram count', error);
      }
    }
    void loadUnread();
    const onUpdated = () => void loadUnread();
    const onFocus = () => {
      if (document.visibilityState === 'visible') void loadUnread();
    };
    window.addEventListener('taxflow:unread-updated', onUpdated);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      active = false;
      window.removeEventListener('taxflow:unread-updated', onUpdated);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, []);

  const badge = (id: Page): { n: number; hot?: boolean; chatUnread?: boolean; stale?: boolean } | null => {
    if (id === 'extract') {
      const n = s.docs.filter((d) => d.status === 'queued' || d.status === 'review').length;
      return n ? { n } : null;
    }
    if (id === 'whatsapp') {
      if (unreadChatTotal > 0) {
        return { n: unreadChatTotal, chatUnread: true, stale: unreadRefreshFailed };
      }
      if (unreadRefreshFailed) return { n: 0, stale: true };
      return null;
    }
    if (id === 'deadlines') {
      const n = allTasks(s.tasks).filter((x) => x.st === 'overdue').length;
      return n ? { n, hot: true } : null;
    }
    return null;
  };

  const initials = s.currentUser?.name
    ? s.currentUser.name.split(' ').filter(Boolean).map((n) => n[0]).join('').substring(0, 2).toUpperCase()
    : 'CA';

  return (
    <nav className={`side${collapsed ? ' collapsed' : ''}`} aria-label="Pages">
      {/* Collapse Toggle Button */}
      <div className="side-header">
        <button
          className="sidebar-toggle"
          onClick={() => dispatch({ type: 'TOGGLE_SIDEBAR' })}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          <span className="sidebar-toggle-icon" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <line x1="4" y1="6" x2="20" y2="6" />
              <line x1="4" y1="12" x2="20" y2="12" />
              <line x1="4" y1="18" x2="20" y2="18" />
            </svg>
          </span>
          {!collapsed && <span className="sidebar-toggle-label">Collapse</span>}
        </button>
      </div>

      {/* Navigation Groups Container (Scrolls independently if needed) */}
      <div className="side-nav-scroll">
        {NAV.map((g) => (
          <div key={g.g} className="nav-group">
            {!collapsed && <div className="gtitle">{g.g}</div>}
            {g.items.filter(([id]) => id !== 'extraction-review' || Boolean(s.ui.review?.documentId)).map(([id, label, icon]) => {
              const b = badge(id);
              const isActive = s.page === id;
              return (
                <button
                  key={id}
                  className={'nav' + (isActive ? ' on' : '') + (id === 'extraction-review' ? ' nav-review' : '') + ` nav-item-${id}`}
                  data-tour={`nav-${id}`}
                  data-icon={icon}
                  onClick={() => dispatch({ type: 'GO', page: id })}
                  title={collapsed ? `${label}${b?.stale ? ' (reconnecting; showing last known count)' : b ? ` (${b.n})` : ''}` : undefined}
                  aria-label={label}
                  aria-current={isActive ? 'page' : undefined}
                >
                  <span className={`nav-icon nav-icon-${icon} nav-icon-page-${id}`}>
                    <Icon name={icon} size={18} />
                  </span>
                  {!collapsed && <span className="lb">{label}</span>}
                  {b?.stale
                    ? <span className={'bd' + (b.chatUnread ? ' chat-unread' : '')} role="status" aria-label="Reconnecting; showing last known unread count">↻{b.n > 0 ? ` ${b.n}` : ''}</span>
                    : b && <span className={'bd' + (b.hot ? ' hot' : '') + (b.chatUnread ? ' chat-unread' : '')}>{b.n}</span>}
                  {id === 'extraction-review' && <span className="review-nav-dot" aria-label="Review required" />}
                  {isActive && <span className="nav-active-bar" />}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* User Profile Card - Permanently Shifted to Sidebar Most Bottom */}
      <div className="side-footer">
        <div
          className={`me${s.page === 'profile' ? ' active' : ''}`}
          data-tour="profile-card"
          title="Open your profile"
          onClick={() => dispatch({ type: 'GO', page: 'profile' })}
          role="button"
          tabIndex={0}
          aria-label="Open your profile"
          onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); dispatch({ type: 'GO', page: 'profile' }); } }}
        >
          <div className="me-avatar-wrap">
            <span className="av me-av">
              {initials}
            </span>
          </div>
          {!collapsed && (
            <div className="me-info">
              <b className="me-name">
                {s.currentUser?.name || 'Personal workspace'}
              </b>
              <small className="me-role">
                <span className="me-role-text">{s.currentUser?.role || 'Managing Partner'}</span>
              </small>
            </div>
          )}
          <button
            type="button"
            className="logout-btn"
            onClick={event => { event.stopPropagation(); dispatch({ type: 'LOGOUT' }); }}
            title="Sign out"
            aria-label="Sign out"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="logout-icon">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
          </button>
        </div>
      </div>
    </nav>
  );
}
