import { Icon } from '../Icon';

interface InboxTopBarProps {
  channel: 'whatsapp' | 'telegram';
  onChannelChange: (channel: 'whatsapp' | 'telegram') => void;
  activeTab: 'chats' | 'reminders' | 'templates';
  onTabChange: (tab: 'chats' | 'reminders' | 'templates') => void;
  activeSchedulesCount: number;
  telegramLoading: boolean;
  telegramReady: boolean;
  telegramBot: string;
  isTelegramConversationLoading: boolean;
  isTelegramLinkedForCurrentClient: boolean;
  totalUnreadAcrossClients: number;
  unreadRefreshFailed: boolean;
  telegramConnecting: boolean;
  onConnectTelegram: () => void;
  /** Whether a manual connection refresh is in progress */
  isRefreshing: boolean;
  /** Refresh error message, if the last refresh attempt failed */
  refreshError: string;
  /** Trigger a full refresh of both Telegram status and the current client conversation */
  onRefreshConnections: () => void;
  whatsAppLoading: boolean;
  whatsAppReady: boolean;
  onOpenSchedule: () => void;
}

export function InboxTopBar({
  channel,
  onChannelChange,
  activeTab,
  onTabChange,
  activeSchedulesCount,
  telegramLoading,
  telegramReady,
  telegramBot,
  isTelegramConversationLoading,
  isTelegramLinkedForCurrentClient,
  totalUnreadAcrossClients,
  unreadRefreshFailed,
  telegramConnecting,
  onConnectTelegram,
  isRefreshing,
  refreshError,
  onRefreshConnections,
  whatsAppLoading,
  whatsAppReady,
  onOpenSchedule,
}: InboxTopBarProps) {
  const refreshDisabled = isRefreshing || telegramLoading || isTelegramConversationLoading || telegramConnecting;

  return (
    <header className="inbox-topbar" data-tour="inbox-controls">
      <div className="inbox-topbar-left">
        <label className="wa-channel-control" htmlFor="inbox-channel">
          <span>Channel</span>
          <select
            id="inbox-channel"
            className="sel"
            value={channel}
            onChange={(e) => onChannelChange(e.target.value as 'whatsapp' | 'telegram')}
          >
            <option value="telegram">Telegram</option>
            <option value="whatsapp">WhatsApp</option>
          </select>
        </label>

        {channel === 'telegram' && (
          <div className="inbox-status-pills">
            <span className={'chip ' + (telegramLoading ? 'amber' : telegramReady ? 'green' : 'amber')}>
              <i className="sdot" style={{ margin: 0 }} />
              {telegramLoading ? 'Checking…' : telegramReady ? `@${telegramBot}` : 'Offline'}
            </span>
            <span
              className={
                'chip wa-linked-status ' +
                (isTelegramConversationLoading ? 'amber' : isTelegramLinkedForCurrentClient ? 'green' : 'amber')
              }
            >
              {isTelegramConversationLoading ? 'Loading…' : isTelegramLinkedForCurrentClient ? 'Client linked' : 'Not linked'}
            </span>

            {/* ── Refresh connections button ── */}
            <button
              type="button"
              className={`inbox-refresh-btn${isRefreshing ? ' refreshing' : ''}${refreshError ? ' has-error' : ''}`}
              onClick={onRefreshConnections}
              disabled={refreshDisabled}
              aria-label={
                isRefreshing
                  ? 'Refreshing connections…'
                  : refreshError
                    ? `Refresh failed: ${refreshError}. Click to retry.`
                    : 'Refresh Telegram status and client link'
              }
              title={
                isRefreshing
                  ? 'Refreshing connections…'
                  : refreshError
                    ? `Error: ${refreshError} — click to retry`
                    : 'Refresh Telegram status and client link'
              }
            >
              <svg
                className="inbox-refresh-icon"
                viewBox="0 0 16 16"
                width="13"
                height="13"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M13.65 2.35A8 8 0 1 0 15 8h-1.5A6.5 6.5 0 1 1 8 1.5c1.8 0 3.43.73 4.6 1.9L10 6h5V1l-1.35 1.35Z"
                  fill="currentColor"
                />
              </svg>
              {refreshError && !isRefreshing && (
                <svg
                  className="inbox-refresh-error-dot"
                  viewBox="0 0 6 6"
                  width="6"
                  height="6"
                  aria-hidden="true"
                >
                  <circle cx="3" cy="3" r="3" fill="currentColor" />
                </svg>
              )}
            </button>

            {totalUnreadAcrossClients > 0 && (
              <span
                className="chip wa-total-unread-pill"
                title={`${totalUnreadAcrossClients} unread message${totalUnreadAcrossClients > 1 ? 's' : ''}`}
              >
                <span className="wa-unread-glow-dot" />
                {totalUnreadAcrossClients} unread
              </span>
            )}
            {unreadRefreshFailed && (
              <span className="chip amber" role="status" title="Showing the last known unread count while the backend reconnects.">
                Reconnecting…
              </span>
            )}
          </div>
        )}

        {channel === 'whatsapp' && (
          <div className="inbox-status-pills">
            <span className={'chip ' + (whatsAppLoading ? 'amber' : whatsAppReady ? 'green' : 'amber')}>
              <i className="sdot" style={{ margin: 0 }} />
              {whatsAppLoading ? 'Checking…' : whatsAppReady ? 'WhatsApp connected' : 'Not configured'}
            </span>
          </div>
        )}
      </div>

      <div className="inbox-tabs-segmented" role="tablist" aria-label="Client inbox sections">
        {(['chats', 'reminders', 'templates'] as const).map((tab) => (
          <button
            key={tab}
            id={`inbox-tab-${tab}`}
            data-tour={`nav-wa-${tab}`}
            type="button"
            role="tab"
            aria-selected={activeTab === tab}
            aria-controls={`inbox-panel-${tab}`}
            className={`inbox-tab-btn${activeTab === tab ? ' on' : ''}`}
            onClick={() => onTabChange(tab)}
          >
            <Icon
              name={tab === 'chats' ? 'chat' : tab === 'reminders' ? 'clock' : 'file'}
              size={13}
            />
            <span>
              {tab === 'chats'
                ? 'Chats'
                : tab === 'reminders'
                  ? `Scheduled (${activeSchedulesCount})`
                  : 'Templates'}
            </span>
          </button>
        ))}
      </div>

      <div className="inbox-topbar-actions">
        <button type="button" className="btn sm inbox-schedule-btn" onClick={onOpenSchedule}>
          <Icon name="plus" size={13} />
          <span>Schedule</span>
        </button>
        {channel === 'telegram' && (
          <button
            type="button"
            className="btn sm wa-connect-btn"
            onClick={onConnectTelegram}
            disabled={telegramLoading || isTelegramConversationLoading || telegramConnecting || !telegramReady}
          >
            {telegramConnecting && <span className="spin" />}
            <span>
              {telegramConnecting ? 'Connecting…' : isTelegramLinkedForCurrentClient ? 'Reconnect client' : 'Connect client'}
            </span>
          </button>
        )}
      </div>
    </header>
  );
}
