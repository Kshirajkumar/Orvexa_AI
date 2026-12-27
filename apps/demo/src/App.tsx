import { Component, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { AppProvider, useAppState, useDispatch } from './state/store';
import { Titlebar } from './components/Titlebar';
import { Sidebar } from './components/Sidebar';
import { Chat } from './components/Chat';
import { Dashboard } from './pages/Dashboard';
import { AppTour, markTourWelcomeSeen, shouldShowTourWelcome, TourWelcome } from './components/AppTour';
import { ToastHost } from './components/ToastHost';
import { BrandLogo } from './components/BrandLogo';
import { Icon } from './components/Icon';
import './styles/navigation.css';

const ExtractPage = lazy(() => import('./pages/Extract').then(module => ({ default: module.ExtractPage })));
const ExtractionReviewPage = lazy(() => import('./pages/ExtractionReview').then(module => ({ default: module.ExtractionReviewPage })));
const WhatsAppPage = lazy(() => import('./pages/WhatsApp').then(module => ({ default: module.WhatsAppPage })));
const FilesPage = lazy(() => import('./pages/Files').then(module => ({ default: module.FilesPage })));
const DeadlinesPage = lazy(() => import('./pages/Deadlines').then(module => ({ default: module.DeadlinesPage })));
const GeneratePage = lazy(() => import('./pages/Generate').then(module => ({ default: module.GeneratePage })));
const ClientsPage = lazy(() => import('./pages/Other').then(module => ({ default: module.ClientsPage })));
const SettingsPage = lazy(() => import('./pages/Other').then(module => ({ default: module.SettingsPage })));
const ProfilePage = lazy(() => import('./pages/Profile').then(module => ({ default: module.ProfilePage })));
const SubscriptionsPage = lazy(() => import('./pages/Subscriptions').then(module => ({ default: module.SubscriptionsPage })));

class PageErrorBoundary extends Component<{ children: ReactNode; resetKey: string }, { hasError: boolean }> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidUpdate(previousProps: { resetKey: string }) {
    if (previousProps.resetKey !== this.props.resetKey && this.state.hasError) {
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
  return <div className="page-loading-fallback" aria-busy="true" style={{ padding: 32, opacity: 0.7 }}>Loading workspace…</div>;
}

function DemoWelcome({ onEnter }: { onEnter: () => void }) {
  return (
    <main className="demo-welcome" aria-labelledby="demo-welcome-title">
      <section className="demo-welcome-card">
        <div className="demo-welcome-story">
          <div className="demo-welcome-brand">
            <BrandLogo className="demo-welcome-logo" />
            <span className="demo-welcome-status"><i aria-hidden="true" /> INTERACTIVE PREVIEW</span>
          </div>
          <div className="demo-welcome-copy">
            <span className="demo-welcome-eyebrow">WELCOME TO ORVEXA</span>
            <h1 id="demo-welcome-title">A first look at <em>calmer practice work.</em></h1>
            <p>Explore the Orvexa workspace with fictional sample records. This preview isn’t connected to a live practice.</p>
          </div>
          <div className="demo-welcome-callout" role="note">
            <Icon name="lock" size={17} />
            <p><strong>Please keep real information out.</strong><span>Do not enter or upload personal, client or financial data.</span></p>
          </div>
          <div className="demo-welcome-actions">
            <button type="button" onClick={onEnter} autoFocus>
              <span>Enter the interactive demo</span>
              <Icon name="chev" size={17} />
            </button>
            <span>No sign-in needed · This is a product preview, not the released app.</span>
          </div>
        </div>
        <div className="demo-welcome-notes">
          <div className="demo-welcome-notes-head">
          <span>DEMO NOTICE &amp; DISCLAIMER</span>
          <p>Please keep these points in mind.</p>
          </div>
          <div className="demo-welcome-note-grid">
            <article className="demo-welcome-note">
              <span className="demo-welcome-note-icon"><Icon name="users" size={16} /></span>
              <div><h2>Fictional data only</h2><p>Names, records, conversations and figures are invented sample data.</p></div>
            </article>
            <article className="demo-welcome-note">
              <span className="demo-welcome-note-icon"><Icon name="lock" size={16} /></span>
              <div><h2>Not connected to a practice</h2><p>Actions stay in this demo workspace; nothing is sent to real clients.</p></div>
            </article>
            <article className="demo-welcome-note">
              <span className="demo-welcome-note-icon"><Icon name="info" size={16} /></span>
              <div><h2>For demonstration only</h2><p>Workflows and outputs are illustrative, not professional or tax advice.</p></div>
            </article>
            <article className="demo-welcome-note">
              <span className="demo-welcome-note-icon"><Icon name="refresh" size={16} /></span>
              <div><h2>An evolving preview</h2><p>Features and sample data may change or reset as Orvexa develops.</p></div>
            </article>
          </div>
        </div>
      </section>
    </main>
  );
}

function Shell() {
  const state = useAppState();
  const dispatch = useDispatch();
  const [demoNoticeAccepted, setDemoNoticeAccepted] = useState(false);
  const [showTourWelcome, setShowTourWelcome] = useState(false);
  const [tourActive, setTourActive] = useState(false);

  useLayoutEffect(() => {
    document.documentElement.setAttribute('data-theme', state.theme);
  }, [state.theme]);

  useEffect(() => {
    document.body.classList.toggle('chat-hidden', !state.chatOpen);
    document.body.classList.toggle('chat-open', state.chatOpen);
    return () => document.body.classList.remove('chat-hidden', 'chat-open');
  }, [state.chatOpen]);

  useEffect(() => {
    if (state.page === 'extraction-review' && state.chatOpen) dispatch({ type: 'TOGGLE_CHAT' });
  }, [state.page, state.chatOpen, dispatch]);

  useEffect(() => {
    if (state.currentUser?.onboardingComplete && state.clients.length > 0 && shouldShowTourWelcome(state.currentUser.id)) {
      setShowTourWelcome(true);
    }
  }, [state.currentUser?.id, state.currentUser?.onboardingComplete, state.clients.length]);

  useEffect(() => {
    document.body.classList.toggle('sidebar-collapsed', !!state.sidebarCollapsed);
  }, [state.sidebarCollapsed]);

  const startTour = useCallback(() => {
    if (state.currentUser) markTourWelcomeSeen(state.currentUser.id);
    setShowTourWelcome(false);
    setTourActive(true);
  }, [state.currentUser]);
  const skipTourWelcome = useCallback(() => {
    if (state.currentUser) markTourWelcomeSeen(state.currentUser.id);
    setShowTourWelcome(false);
  }, [state.currentUser]);
  const finishTour = useCallback(() => setTourActive(false), []);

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
  }[state.page] || Dashboard;

  if (!demoNoticeAccepted) {
    return <DemoWelcome onEnter={() => setDemoNoticeAccepted(true)} />;
  }

  return (
    <div className="app">
      <div className="demo-mode-banner" role="status">
        <span><b>INTERACTIVE DEMO</b><span>Fictional data · local-only; files and messages are never sent</span></span>
        <button type="button" onClick={() => dispatch({ type: 'LOGOUT' })}>Reset demo</button>
      </div>
      <Titlebar />
      <div className="shell">
        <Sidebar />
        <main className={`main${state.page === 'whatsapp' ? ' main-inbox' : ''}`}>
          <div key={state.page} className="page-transition">
            <PageErrorBoundary resetKey={state.page}>
              <Suspense fallback={<PageFallback />}>
                {state.page === 'settings' ? <SettingsPage onStartTour={startTour} /> : <Page />}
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

export default function App() {
  return (
    <AppProvider>
      <ToastHost />
      <Shell />
    </AppProvider>
  );
}
