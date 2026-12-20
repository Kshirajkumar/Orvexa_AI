/**
 * Orvexa — Onboarding Flow
 *
 * A premium onboarding shown to every new user
 * after their first login, until onboardingComplete = true.
 *
 * Personal profile and optional initial client setup.
 */

import { useRef, useState } from 'react';
import { useAppState, useDispatch } from '../state/store';
import { apiCompleteOnboarding, apiUpdateProfile, createClient, fetchClients } from '../lib/api';
import { ClientFormCard, type ClientFormValues } from '../components/ClientFormCard';
import { BrandLogo } from '../components/BrandLogo';

// ─── Client Row for adding clients inline ──────────────────────
interface ClientDraft extends ClientFormValues {
  id: string;
}

// ─── Main Onboarding Flow ──────────────────────────────────────
export function OnboardingFlow() {
  const state = useAppState();
  const dispatch = useDispatch();
  const user = state.currentUser!;

  const [name, setName] = useState(user.name || '');
  const [practiceType, setPracticeType] = useState(user.practiceType || 'Chartered Accountant (CA)');
  const [membershipNo, setMembershipNo] = useState(user.membershipNo || '');
  const [clients, setClients] = useState<ClientDraft[]>([]);
  const [step, setStep] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const savedClientIds = useRef(new Set<string>());
  const profileSaved = useRef(false);

  function addClient() {
    setClients(prev => [
      ...prev,
      { id: crypto.randomUUID(), name: '', entityType: 'Individual', pan: '', gstin: '', phone: '', email: '', countryId: '', filingTypes: [] }
    ]);
  }

  function updateClient(id: string, field: keyof ClientFormValues, value: string | string[]) {
    setClients(prev => prev.map(c => c.id === id ? { ...c, [field]: value } : c));
  }

  function removeClient(id: string) {
    setClients(prev => prev.filter(c => c.id !== id));
  }

  function restartOnboarding() {
    setName(user.name || '');
    setPracticeType(user.practiceType || 'Chartered Accountant (CA)');
    setMembershipNo(user.membershipNo || '');
    setClients([]);
    setStep(0);
    setSaveError('');
    savedClientIds.current.clear();
    profileSaved.current = false;
  }

  function continueToClients() {
    if (!name.trim()) {
      setSaveError('Please enter your full name before continuing.');
      return;
    }
    setSaveError('');
    setStep(1);
  }

  function continueToReview() {
    const validClients = clients.filter(client => client.name.trim());
    if (validClients.some(client => !client.countryId)) {
      setSaveError('Please select a country for every client you added.');
      return;
    }
    setSaveError('');
    setStep(2);
  }

  // Nothing is sent to the backend until the user confirms the final review.
  async function finishOnboarding() {
    if (saving) return;
    setSaving(true);
    setSaveError('');

    try {
      if (!profileSaved.current) {
        const profileRes = await apiUpdateProfile({ name: name.trim(), practiceType, membershipNo: membershipNo.trim() || undefined });
        if (!profileRes.success) throw new Error(profileRes.message || 'We could not save your practice details. Please try again.');
        if (profileRes.user) dispatch({ type: 'UPDATE_USER', user: profileRes.user });
        profileSaved.current = true;
      }

      const validClients = clients.filter(client => client.name.trim());
      for (const c of validClients) {
        if (savedClientIds.current.has(c.id)) continue;
        const created = await createClient({
          name: c.name.trim(),
          pan: c.pan.trim(),
          gstin: c.gstin.trim(),
          phone: c.phone.trim(),
          email: c.email.trim(),
          entityType: c.entityType,
          countryId: c.countryId,
          filingTypes: c.filingTypes,
          status: 'active'
        });
        if (!created) throw new Error(`Could not save client "${c.name.trim()}". Please try again.`);
        savedClientIds.current.add(c.id);
      }

      const completion = await apiCompleteOnboarding();
      if (!completion.success) throw new Error(completion.message || 'Could not complete onboarding.');
      const savedClients = await fetchClients();
      dispatch({ type: 'API_CLIENTS_LOADED', userId: user.id, clients: savedClients });
      dispatch({ type: 'COMPLETE_ONBOARDING' });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '';
      setSaveError(message || 'Something unexpected happened while saving. Your answers are still here. Please try again, restart setup, or sign out.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="ob-overlay">
      <div className="ob-card ob-slide-in">
        {/* Header */}
        <div className="ob-header">
          <div className="ob-logo">
            <BrandLogo className="onboarding-brand-logo" />
          </div>
          <div className="ob-header-status">
            <span className="ob-secure-chip"><i /> Secure setup</span>
            <span className="ob-step-count">01 / 01</span>
          </div>
        </div>

        {/* ── STEP 1: Profile & Clients ── */}
          <div className="ob-body">
            <div className="ob-welcome-kicker"><span className="ob-kicker-dot" /> Workspace setup <span>Private by design</span></div>
            <h1 className="ob-title">{step === 0 ? 'Set Up Your Practice' : step === 1 ? 'Add Your First Clients' : 'Review Your Setup'}</h1>
            <p className="ob-subtitle">{step === 0 ? 'Tell us about your practice. Your answers stay here until you finish.' : step === 1 ? 'Add clients now, or continue and add them later.' : 'Check your answers. We only save them when you finish setup.'}</p>

            <div className="ob-setup-rail" aria-label="Onboarding stages">
              <div className={step === 0 ? 'is-active' : ''}><b>01</b><span>Your practice</span></div>
              <div className={step === 1 ? 'is-active' : ''}><b>02</b><span>First client</span></div>
              <div className={step === 2 ? 'is-active' : ''}><b>03</b><span>Review & save</span></div>
            </div>

            {step === 0 && <>
              <div className="ob-section-label">Your Practice Details</div>
              <div className="ob-form-grid">
                <input className="ob-input" placeholder="Your Full Name *" value={name} onChange={e => setName(e.target.value)} />
                <select className="ob-input ob-select" value={practiceType} onChange={e => setPracticeType(e.target.value)}>
                  <option>Chartered Accountant (CA)</option>
                  <option>Individual</option>
                </select>
                <input className="ob-input" placeholder="ICAI / Membership No. (optional)" value={membershipNo} onChange={e => setMembershipNo(e.target.value)} />
              </div>
            </>}

            {step === 1 && <>
              <div className="ob-section-label">Your Clients <span className="ob-label-hint">Optional — you can add clients later</span></div>
              <div className="ob-clients-list">
                {clients.map(c => <ClientFormCard key={c.id} form={c} onChange={(field, value) => updateClient(c.id, field, value)} dismissLabel="Remove" onDismiss={() => removeClient(c.id)} />)}
                {clients.length === 0 && <div className="ob-empty-clients"><span>No clients added yet</span></div>}
              </div>
              <button className="ob-add-client-btn" onClick={addClient}>+ Add a Client</button>
            </>}

            {step === 2 && <div className="ob-review-summary">
              <div><b>Your name</b><span>{name.trim()}</span></div>
              <div><b>Practice type</b><span>{practiceType}</span></div>
              {membershipNo.trim() && <div><b>Membership number</b><span>{membershipNo.trim()}</span></div>}
              <div><b>Clients to add</b><span>{clients.filter(client => client.name.trim()).map(client => client.name.trim()).join(', ') || 'None — add them later'}</span></div>
            </div>}

            {saveError && <div className="ob-error" role="alert">{saveError}</div>}

            <div className="ob-actions">
              {step > 0 ? <button className="ob-skip" onClick={() => { setSaveError(''); setStep(step - 1); }} disabled={saving}>Back</button> : <button className="ob-skip" onClick={restartOnboarding} disabled={saving}>Restart</button>}
              {step === 0 && <button className="ob-btn-primary" onClick={continueToClients}>Continue</button>}
              {step === 1 && <button className="ob-btn-primary" onClick={continueToReview}>Review setup</button>}
              {step === 2 && <button className="ob-btn-primary" onClick={() => void finishOnboarding()} disabled={saving}>
                {saving ? <span className="ob-spinner" /> : 'Finish & Save'}
              </button>}
            </div>
            <div className="ob-recovery-actions">
              <button onClick={restartOnboarding} disabled={saving}>Restart setup</button>
              <button onClick={() => dispatch({ type: 'LOGOUT' })} disabled={saving}>Sign out</button>
            </div>
          </div>

      </div>

      <style>{`
        .ob-overlay {
          position: fixed;
          inset: 0;
          background: radial-gradient(ellipse at 20% 50%, rgba(99, 102, 241, 0.15) 0%, transparent 60%),
                      radial-gradient(ellipse at 80% 20%, rgba(16, 185, 129, 0.12) 0%, transparent 50%),
                      #0a0a0f;
          display: flex;
          align-items: center;
          justify-content: center;
          z-index: 9999;
          padding: 24px;
          overflow-y: auto;
        }

        .ob-card {
          position: relative;
          background: rgba(255,255,255,0.04);
          border: 1px solid rgba(148,163,184,0.18);
          border-radius: 24px;
          width: 100%;
          max-width: 760px;
          backdrop-filter: blur(24px);
          box-shadow: 0 32px 80px rgba(0,0,0,0.6), 0 0 0 1px rgba(255,255,255,0.05);
          overflow: hidden;
          transition: transform 0.35s cubic-bezier(0.4,0,0.2,1), opacity 0.35s;
        }
        .ob-card::before {
          content: '';
          position: absolute;
          inset: 0 0 auto;
          height: 2px;
          background: linear-gradient(90deg, #34d399, #60a5fa 48%, #a78bfa);
          box-shadow: 0 0 24px rgba(96,165,250,.5);
        }

        .ob-slide-in  { transform: translateY(0);    opacity: 1; }
        .ob-slide-out { transform: translateY(-24px); opacity: 0; }

        .ob-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 20px 28px;
          border-bottom: 1px solid rgba(255,255,255,0.07);
          background: linear-gradient(105deg, rgba(255,255,255,0.055), rgba(96,165,250,0.035));
        }

        .ob-logo { display: flex; align-items: center; }

        .ob-header-status { display: flex; align-items: center; gap: 12px; }
        .ob-secure-chip {
          display: inline-flex; align-items: center; gap: 6px;
          padding: 6px 10px; border: 1px solid rgba(52,211,153,.22);
          border-radius: 99px; background: rgba(52,211,153,.08);
          color: #86efac; font-size: 10px; font-weight: 700;
          letter-spacing: .04em; text-transform: uppercase;
        }
        .ob-secure-chip i { width: 6px; height: 6px; border-radius: 50%; background: #34d399; box-shadow: 0 0 9px rgba(52,211,153,.8); }
        .ob-step-count { color: rgba(255,255,255,.35); font-size: 11px; font-variant-numeric: tabular-nums; letter-spacing: .08em; }

        .ob-dots { display: flex; gap: 8px; }
        .ob-dot {
          width: 8px; height: 8px;
          border-radius: 50%;
          background: rgba(255,255,255,0.2);
          transition: all 0.3s;
        }
        .ob-dot.active { background: #6366f1; width: 24px; border-radius: 4px; }
        .ob-dot.done   { background: #10b981; }

        .ob-body { padding: 32px 28px 28px; background: radial-gradient(circle at 100% 0%, rgba(96,165,250,.06), transparent 34%); }
        .ob-tour-body { padding-bottom: 20px; }

        .ob-welcome-kicker { display: flex; align-items: center; gap: 7px; margin-bottom: 12px; color: #93c5fd; font-size: 10px; font-weight: 750; letter-spacing: .13em; text-transform: uppercase; }
        .ob-welcome-kicker > span:last-child { color: rgba(255,255,255,.32); font-weight: 500; letter-spacing: .02em; text-transform: none; }
        .ob-kicker-dot { width: 6px; height: 6px; border-radius: 50%; background: #60a5fa; box-shadow: 0 0 12px rgba(96,165,250,.85); }

        .ob-setup-rail { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 22px 0 28px; padding: 12px; border: 1px solid rgba(148,163,184,.13); border-radius: 15px; background: rgba(15,23,42,.32); }
        .ob-setup-rail div { display: flex; align-items: center; gap: 8px; min-width: 0; color: rgba(255,255,255,.35); font-size: 11px; }
        .ob-setup-rail b { display: grid; place-items: center; width: 24px; height: 24px; flex: 0 0 24px; border: 1px solid rgba(148,163,184,.18); border-radius: 8px; color: rgba(255,255,255,.42); font-size: 10px; }
        .ob-setup-rail span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .ob-setup-rail .is-active { color: #dbeafe; }
        .ob-setup-rail .is-active b { border-color: rgba(96,165,250,.55); background: rgba(96,165,250,.14); color: #bfdbfe; box-shadow: 0 0 14px rgba(96,165,250,.14); }

        .ob-step-badge {
          display: inline-block;
          font-size: 11px;
          font-weight: 600;
          letter-spacing: 0.08em;
          text-transform: uppercase;
          color: #6366f1;
          background: rgba(99,102,241,0.12);
          border: 1px solid rgba(99,102,241,0.25);
          border-radius: 20px;
          padding: 4px 12px;
          margin-bottom: 14px;
        }

        .ob-title {
          font-size: 30px;
          font-weight: 700;
          color: #fff;
          letter-spacing: -0.5px;
          margin: 0 0 10px;
          line-height: 1.2;
        }

        .ob-subtitle {
          font-size: 14.5px;
          color: rgba(255,255,255,0.6);
          margin: 0 0 24px;
          line-height: 1.6;
        }

        .ob-section-label {
          font-size: 11px;
          font-weight: 600;
          letter-spacing: 0.08em;
          text-transform: uppercase;
          color: rgba(255,255,255,0.4);
          margin-bottom: 10px;
          display: flex;
          align-items: center;
          gap: 10px;
        }
        .ob-label-hint { font-size: 11px; font-weight: 400; text-transform: none; letter-spacing: 0; color: rgba(255,255,255,0.3); }
        .ob-mt { margin-top: 22px; }

        .ob-form-grid {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 10px;
        }

        .ob-input {
          width: 100%;
          background: rgba(255,255,255,0.06);
          border: 1px solid rgba(255,255,255,0.1);
          border-radius: 10px;
          padding: 10px 14px;
          color: #fff;
          font-size: 14px;
          outline: none;
          box-sizing: border-box;
          transition: border-color 0.2s, background 0.2s;
        }
        .ob-input::placeholder { color: rgba(255,255,255,0.3); }
        .ob-input:focus { border-color: rgba(99,102,241,0.6); background: rgba(255,255,255,0.09); }
        .ob-select { cursor: pointer; }
        .ob-select option { background: #1a1a2e; color: #fff; }

        .ob-clients-list { display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow-y: auto; padding-right: 2px; }
        .ob-empty-clients { text-align: center; padding: 16px; color: rgba(255,255,255,0.25); font-size: 13px; border: 1px dashed rgba(255,255,255,0.1); border-radius: 10px; }

        .ob-client-row { display: flex; gap: 8px; align-items: flex-start; }
        .ob-client-fields { display: grid; grid-template-columns: 2fr 1fr 1.2fr 1.4fr 1fr; gap: 8px; flex: 1; }

        .ob-remove-btn {
          width: 34px; height: 38px;
          flex-shrink: 0;
          background: rgba(239,68,68,0.12);
          border: 1px solid rgba(239,68,68,0.2);
          border-radius: 8px;
          color: #ef4444;
          font-size: 12px;
          cursor: pointer;
          display: flex; align-items: center; justify-content: center;
          transition: background 0.2s;
          margin-top: 1px;
        }
        .ob-remove-btn:hover { background: rgba(239,68,68,0.22); }

        .ob-add-client-btn {
          margin-top: 10px;
          background: none;
          border: 1px dashed rgba(99,102,241,0.4);
          border-radius: 10px;
          color: #6366f1;
          font-size: 13px;
          font-weight: 500;
          padding: 9px 16px;
          cursor: pointer;
          width: 100%;
          transition: background 0.2s, border-color 0.2s;
        }
        .ob-add-client-btn:hover { background: rgba(99,102,241,0.08); border-color: rgba(99,102,241,0.6); }

        .ob-error {
          margin-top: 12px;
          padding: 10px 14px;
          background: rgba(239,68,68,0.1);
          border: 1px solid rgba(239,68,68,0.25);
          border-radius: 10px;
          color: #fca5a5;
          font-size: 13px;
        }

        .ob-actions {
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-top: 24px;
          gap: 12px;
        }
        .ob-actions-center { justify-content: center; }

        .ob-skip {
          background: none;
          border: none;
          color: rgba(255,255,255,0.4);
          font-size: 13px;
          cursor: pointer;
          padding: 4px 0;
          transition: color 0.2s;
        }
        .ob-skip:hover { color: rgba(255,255,255,0.7); }

        .ob-btn-primary {
          display: flex;
          align-items: center;
          gap: 8px;
          background: linear-gradient(135deg, #6366f1, #8b5cf6);
          border: none;
          border-radius: 12px;
          color: #fff;
          font-size: 14px;
          font-weight: 600;
          padding: 11px 24px;
          cursor: pointer;
          transition: opacity 0.2s, transform 0.15s, box-shadow 0.2s;
          box-shadow: 0 4px 16px rgba(99,102,241,0.3);
          white-space: nowrap;
        }
        .ob-btn-primary:hover:not(:disabled) { opacity: 0.9; transform: translateY(-1px); box-shadow: 0 6px 20px rgba(99,102,241,0.4); }
        .ob-btn-primary:disabled { opacity: 0.5; cursor: not-allowed; transform: none; }
        .ob-btn-large { font-size: 15px; padding: 13px 32px; }

        .ob-btn-secondary {
          background: rgba(255,255,255,0.07);
          border: 1px solid rgba(255,255,255,0.12);
          border-radius: 10px;
          color: rgba(255,255,255,0.8);
          font-size: 13px;
          font-weight: 500;
          padding: 10px 16px;
          cursor: pointer;
          transition: background 0.2s;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .ob-btn-secondary:hover:not(:disabled) { background: rgba(255,255,255,0.12); }
        .ob-btn-secondary:disabled { opacity: 0.5; cursor: not-allowed; }

        .ob-spinner {
          display: inline-block;
          width: 16px; height: 16px;
          border: 2px solid rgba(255,255,255,0.3);
          border-top-color: #fff;
          border-radius: 50%;
          animation: ob-spin 0.7s linear infinite;
        }
        @keyframes ob-spin { to { transform: rotate(360deg); } }

        /* Vault step */
        .ob-vault-visual {
          display: flex;
          align-items: center;
          gap: 20px;
          background: rgba(16,185,129,0.06);
          border: 1px solid rgba(16,185,129,0.15);
          border-radius: 14px;
          padding: 20px 24px;
          margin-bottom: 20px;
        }
        .ob-vault-icon { font-size: 40px; }
        .ob-vault-lines { display: flex; flex-direction: column; gap: 6px; flex: 1; }
        .ob-vault-line {
          height: 8px;
          background: linear-gradient(90deg, rgba(16,185,129,0.4), rgba(16,185,129,0.1));
          border-radius: 4px;
          animation: ob-pulse 2s ease-in-out infinite;
        }
        .ob-vault-line.l1 { width: 70%; }
        .ob-vault-line.l2 { width: 90%; animation-delay: 0.3s; }
        .ob-vault-line.l3 { width: 55%; animation-delay: 0.6s; }
        @keyframes ob-pulse { 0%,100% { opacity: 0.5; } 50% { opacity: 1; } }

        .ob-vault-info-grid {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 8px;
          margin-bottom: 20px;
        }
        .ob-vault-info-item {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 10px 14px;
          background: rgba(255,255,255,0.04);
          border-radius: 10px;
          font-size: 13px;
          color: rgba(255,255,255,0.65);
        }
        .ob-vault-info-icon { font-size: 16px; }

        .ob-vault-path-row { display: flex; gap: 10px; align-items: center; }
        .ob-vault-input { flex: 1; font-family: monospace; font-size: 13px; }

        .ob-vault-note { margin-top: 10px; color: var(--tx2); font-size: 12px; }
        .ob-vault-preview {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-top: 10px;
          padding: 10px 14px;
          background: rgba(16,185,129,0.08);
          border: 1px solid rgba(16,185,129,0.2);
          border-radius: 10px;
          font-size: 13px;
          color: #6ee7b7;
        }
        .ob-vault-preview code { font-family: monospace; word-break: break-all; }

        .ob-review-summary { display: grid; gap: 10px; margin: 22px 0; }
        .ob-review-summary > div { display: flex; justify-content: space-between; gap: 16px; padding: 13px 15px; border: 1px solid rgba(255,255,255,.08); border-radius: 10px; background: rgba(255,255,255,.035); }
        .ob-review-summary b { color: rgba(255,255,255,.55); font-size: 12px; }
        .ob-review-summary span { color: rgba(255,255,255,.9); text-align: right; overflow-wrap: anywhere; }
        .ob-recovery-actions { display: flex; justify-content: flex-end; gap: 14px; margin-top: 14px; }
        .ob-recovery-actions button { border: 0; padding: 4px 0; background: transparent; color: rgba(255,255,255,.55); font: inherit; font-size: 12px; cursor: pointer; }
        .ob-recovery-actions button:hover:not(:disabled) { color: #fff; }
        .ob-recovery-actions button:disabled { opacity: .45; cursor: not-allowed; }

        .ob-vault-success {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-top: 12px;
          padding: 12px 16px;
          background: rgba(16,185,129,0.12);
          border: 1px solid rgba(16,185,129,0.3);
          border-radius: 10px;
          color: #6ee7b7;
          font-size: 14px;
          font-weight: 500;
          animation: ob-fade-in 0.4s ease;
        }
        .ob-success-check {
          width: 24px; height: 24px;
          background: #10b981;
          border-radius: 50%;
          display: flex; align-items: center; justify-content: center;
          color: #fff;
          font-size: 13px;
          font-weight: 700;
        }

        /* Tour step */
        .ob-features-grid {
          display: flex;
          flex-direction: column;
          gap: 8px;
          max-height: 380px;
          overflow-y: auto;
          padding-right: 4px;
          margin-bottom: 8px;
        }

        .ob-feature-card {
          display: flex;
          align-items: flex-start;
          gap: 14px;
          padding: 14px 16px;
          background: rgba(255,255,255,0.04);
          border: 1px solid rgba(255,255,255,0.08);
          border-radius: 12px;
          opacity: 0;
          transform: translateY(10px);
          transition: opacity 0.4s ease, transform 0.4s ease, background 0.2s;
        }
        .ob-feature-card.visible { opacity: 1; transform: translateY(0); }
        .ob-feature-card:hover { background: rgba(255,255,255,0.07); }

        .ob-feature-icon { font-size: 22px; flex-shrink: 0; margin-top: 1px; }
        .ob-feature-title { font-size: 14px; font-weight: 600; color: #fff; margin-bottom: 3px; }
        .ob-feature-desc { font-size: 12.5px; color: rgba(255,255,255,0.5); line-height: 1.5; }

        @keyframes ob-fade-in { from { opacity: 0; transform: scale(0.97); } to { opacity: 1; transform: scale(1); } }

        @media (prefers-reduced-motion: reduce) {
          .ob-card, .ob-btn-primary, .ob-feature-card, .ob-vault-line { transition: none; animation: none; }
        }

        @media (max-width: 620px) {
          .ob-overlay { padding: 12px; align-items: flex-start; }
          .ob-card { border-radius: 18px; }
          .ob-header { padding: 16px 18px; }
          .ob-header-status { gap: 7px; }
          .ob-secure-chip { padding: 5px 7px; font-size: 9px; }
          .ob-step-count { display: none; }
          .ob-body { padding: 26px 18px 20px; }
          .ob-title { font-size: 26px; }
          .ob-setup-rail { padding: 9px; gap: 4px; }
          .ob-setup-rail div { gap: 5px; font-size: 9px; }
          .ob-setup-rail b { width: 21px; height: 21px; flex-basis: 21px; }
          .ob-form-grid { grid-template-columns: 1fr; }
          .ob-actions { flex-direction: column-reverse; align-items: stretch; }
          .ob-btn-primary, .ob-skip { justify-content: center; width: 100%; }
          .ob-review-summary > div { flex-direction: column; gap: 5px; }
          .ob-review-summary span { text-align: left; }
        }

        /* Scrollbar */
        .ob-clients-list::-webkit-scrollbar,
        .ob-features-grid::-webkit-scrollbar { width: 4px; }
        .ob-clients-list::-webkit-scrollbar-track,
        .ob-features-grid::-webkit-scrollbar-track { background: transparent; }
        .ob-clients-list::-webkit-scrollbar-thumb,
        .ob-features-grid::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.1); border-radius: 2px; }
      `}</style>
    </div>
  );
}
