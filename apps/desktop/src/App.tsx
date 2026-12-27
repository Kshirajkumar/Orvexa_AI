import { Component, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { getCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link';
import { AppProvider, useAppState } from './state/store';
import { Titlebar } from './components/Titlebar';
import { Sidebar } from './components/Sidebar';
import { Chat } from './components/Chat';
import { AuthPage } from './pages/AuthPage';
import { apiGetMeWithToken } from './lib/api';
import { useDispatch } from './state/store';
import { Dashboard } from './pages/Dashboard';
import { AppTour, markTourWelcomeSeen, shouldShowTourWelcome, TourWelcome } from './components/AppTour';
import { ToastHost } from './components/ToastHost';
import './styles/navigation.css';
import { getCurrentWindow } from '@tauri-apps/api/window';

const OnboardingFlow = lazy(() => import('./pages/OnboardingFlow').then(m => ({ default: m.OnboardingFlow })));
const ExtractPage = lazy(() => import('./pages/Extract').then(m => ({ default: m.ExtractPage })));
const ExtractionReviewPage = lazy(() => import('./pages/ExtractionReview').then(m => ({ default: m.ExtractionReviewPage })));
const WhatsAppPage = lazy(() => import('./pages/WhatsApp').then(m => ({ default: m.WhatsAppPage })));
const FilesPage = lazy(() => import('./pages/Files').then(m => ({ default: m.FilesPage })));
const DeadlinesPage = lazy(() => import('./pages/Deadlines').then(m => ({ default: m.DeadlinesPage })));
const GeneratePage = lazy(() => import('./pages/Generate').then(m => ({ default: m.GeneratePage })));
const ClientsPage = lazy(() => import('./pages/Other').then(m => ({ default: m.ClientsPage })));
const SettingsPage = lazy(() => import('./pages/Other').then(m => ({ default: m.SettingsPage })));
const ProfilePage = lazy(() => import('./pages/Profile').then(m => ({ default: m.ProfilePage })));
const SubscriptionsPage = lazy(() => import('./pages/Subscriptions').then(m => ({ default: m.SubscriptionsPage })));

class PageErrorBoundary extends Component<{ children: ReactNode; resetKey: string }, { hasError: boolean }> {
  state = { hasError: false };
  static getDerivedStateFromError() { return { hasError: true }; }
  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="page-loading-fallback" role="alert" style={{ padding: 32, textAlign: 'center' }}>
          <p style={{ marginBottom: 12 }}>This screen could not be loaded.</p>
          <button type="button" className="btn btn-primary" onClick={() => this.setState({ hasError: false })}>
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function PageFallback() {
  return (
    <div className="page-loading-fallback page-skeleton" role="status" aria-busy="true" aria-label="Loading workspace">
      <div className="page-skeleton-header" aria-hidden="true">
        <span className="page-skeleton-bar page-skeleton-title" />
        <span className="page-skeleton-bar page-skeleton-subtitle" />
      </div>
      <div className="page-skeleton-stats" aria-hidden="true">
        <span className="page-skeleton-card" />
        <span className="page-skeleton-card" />
        <span className="page-skeleton-card" />
      </div>
      <div className="page-skeleton-panel" aria-hidden="true" />
    </div>
  );
}

function Shell() {
  const s = useAppState();
  const dispatch = useDispatch();
  const [showTourWelcome, setShowTourWelcome] = useState(false);
  const [tourActive, setTourActive] = useState(false);

  // Apply the theme before the browser paints the next frame. Using a normal
  // effect here briefly rendered the new page background with the previous
  // text/card variables, which produced the washed-out mixed-theme state.
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-theme', s.theme);
  }, [s.theme]);

  useEffect(() => {
    document.body.classList.toggle('chat-hidden', !s.chatOpen);
    document.body.classList.toggle('chat-open', s.chatOpen);
    return () => {
      document.body.classList.remove('chat-hidden', 'chat-open');
    };
  }, [s.chatOpen]);

  useEffect(() => {
    if (s.page === 'extraction-review' && s.chatOpen) dispatch({ type: 'TOGGLE_CHAT' });
  }, [s.page, s.chatOpen, dispatch]);

  useEffect(() => {
    // The tour is useful only after the practice has a real first client.
    // Completing profile setup alone must not interrupt an empty workspace.
    if (s.currentUser?.onboardingComplete && s.clients.length > 0 && shouldShowTourWelcome(s.currentUser.id)) {
      setShowTourWelcome(true);
    }
  }, [s.currentUser?.id, s.currentUser?.onboardingComplete, s.clients.length]);

  useEffect(() => {
    document.body.classList.toggle('sidebar-collapsed', !!s.sidebarCollapsed);
  }, [s.sidebarCollapsed]);

  const startTour = useCallback(() => {
    if (s.currentUser) markTourWelcomeSeen(s.currentUser.id);
    setShowTourWelcome(false);
    setTourActive(true);
  }, [s.currentUser]);

  const skipTourWelcome = useCallback(() => {
    if (s.currentUser) markTourWelcomeSeen(s.currentUser.id);
    setShowTourWelcome(false);
  }, [s.currentUser]);

  const finishTour = useCallback(() => setTourActive(false), []);

  // Not authenticated → show login / signup page
  if (!s.currentUser) {
    return <AuthPage />;
  }

  // Authenticated but onboarding not complete → show onboarding flow
  if (!s.currentUser.onboardingComplete) {
    return (
      <PageErrorBoundary resetKey="onboarding">
        <Suspense fallback={<PageFallback />}>
          <OnboardingFlow />
        </Suspense>
      </PageErrorBoundary>
    );
  }

  const Page = {
    dashboard: Dashboard,
    extract: ExtractPage,
    'extraction-review': ExtractionReviewPage,
    whatsapp: WhatsAppPage,
    files: FilesPage,
    deadlines: DeadlinesPage,
    generate: GeneratePage,
    clients: ClientsPage,
    subscriptions: SubscriptionsPage,
    profile: ProfilePage,
    settings: SettingsPage,
  }[s.page] || Dashboard;

  return (
    <div className="app">
      <Titlebar />
      <div className="shell">
        <Sidebar />
        <main className={`main${s.page === 'whatsapp' ? ' main-inbox' : ''}`}>
          <div key={s.page} className="page-transition">
            <PageErrorBoundary resetKey={s.page}>
              <Suspense fallback={<PageFallback />}>
                {s.page === 'settings' ? <SettingsPage onStartTour={startTour} /> : <Page />}
              </Suspense>
            </PageErrorBoundary>
          </div>
        </main>
        <Chat />
      </div>
      {showTourWelcome && !tourActive && <TourWelcome onStart={startTour} onSkip={skipTourWelcome} />}
      {tourActive && <AppTour onFinish={finishTour} />}
    </div>
  );
}

function AuthDeepLinkHandler() {
  const dispatch = useDispatch();

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const handledUrls = new Set<string>();

    const handleUrls = async (urls: string[]) => {
      const passwordResetUrl = urls.find((url) =>
        url.startsWith('orvexa://auth/password-reset-success') ||
        url.startsWith('orvvexa://auth/password-reset-success')
      );
      if (passwordResetUrl && !disposed && !handledUrls.has(passwordResetUrl)) {
        handledUrls.add(passwordResetUrl);
        window.dispatchEvent(new CustomEvent('orvexa:password-reset-complete'));
        try {
          await getCurrentWindow().show();
          await getCurrentWindow().setFocus();
        } catch {
          // The protocol activation still brings the app forward on supported platforms.
        }
        return;
      }
      const callbackUrl = urls.find((url) =>
        url.startsWith('orvexa://auth/callback') ||
        url.startsWith('orvvexa://auth/callback')
      );
      if (!callbackUrl || disposed || handledUrls.has(callbackUrl)) return;
      handledUrls.add(callbackUrl);

      try {
        const parsed = new URL(callbackUrl);
        const params = new URLSearchParams(parsed.hash.replace(/^#/, ''));
        const accessToken = params.get('access_token');
        const refreshToken = params.get('refresh_token') || undefined;

        if (!accessToken) {
          console.error('[AUTH] Confirmation link did not contain an access token.');
          return;
        }

        const response = await apiGetMeWithToken(accessToken);
        if (!disposed && response.success && response.user) {
          dispatch({
            type: 'LOGIN',
            user: response.user,
            token: accessToken,
            refreshToken,
          });
        } else {
          console.error('[AUTH] Confirmation session could not be validated:', response.message);
        }
      } catch (error) {
        console.error('[AUTH] Failed to process confirmation link:', error);
      }
    };

    const start = async () => {
      if (!isTauri()) return;
      try {
        unlisten = await onOpenUrl(handleUrls);
        const startUrls = await getCurrent();
        if (startUrls) await handleUrls(startUrls);
      } catch {
        // The browser build does not provide Tauri's deep-link API.
      }
    };

    void start();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [dispatch]);

  return null;
}

export default function App() {
  return (
    <AppProvider>
      <AuthDeepLinkHandler />
      <ToastHost />
      <Shell />
    </AppProvider>
  );
}
