import { useEffect, useState } from 'react';
import { Icon } from '../components/Icon';
import { useAppState } from '../state/store';
import {
  approveFilingCase,
  createFilingCase,
  exportApprovedFilingCase,
  fetchFilingCase,
  fetchFilingFields,
  fetchPendingPortalFilingDocuments,
  linkFilingCaseDocument,
  rejectFilingCase,
  saveFilingDataVersion,
  type FilingCase,
  type FilingFieldDefinition,
  type PortalPendingDocument,
} from '../lib/api';
import {
  assessmentYearLabel,
  CURRENT_SUPPORTED_ASSESSMENT_YEAR,
  SUPPORTED_ASSESSMENT_YEARS,
} from '../lib/assessmentYear';
import { emitToast } from '../lib/toast';

export function FilingCasePage() {
  const s = useAppState();
  const [clientId, setClientId] = useState<string>(s.clients[0]?.id || '');
  const [formCode, setFormCode] = useState<'ITR1' | 'ITR2'>('ITR1');
  const [assessmentYear, setAssessmentYear] = useState<string>(CURRENT_SUPPORTED_ASSESSMENT_YEAR);
  const [activeCase, setActiveCase] = useState<FilingCase | null>(null);
  const [fields, setFields] = useState<FilingFieldDefinition[]>([]);
  const [pendingDocs, setPendingDocs] = useState<PortalPendingDocument[]>([]);
  const [formDataJson, setFormDataJson] = useState<string>('{\n  "pan": ""\n}');
  const [rejectReason, setRejectReason] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [exportPreview, setExportPreview] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    Promise.all([
      fetchFilingFields(formCode, assessmentYear),
      fetchPendingPortalFilingDocuments(),
    ])
      .then(([loadedFields, loadedDocs]) => {
        if (!active) return;
        setFields(loadedFields);
        setPendingDocs(loadedDocs);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Could not load filing workspace metadata.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [formCode, assessmentYear]);

  async function handleCreateCase() {
    if (!clientId) {
      setError('Select a client first.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const created = await createFilingCase(clientId, formCode, assessmentYear);
      const full = await fetchFilingCase(created.id);
      setActiveCase(full);
      setExportPreview(null);
      emitToast({ kind: 'success', title: 'ITR Filing', message: `Created ${formCode} case for AY ${assessmentYear}.` });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create filing case.');
    } finally {
      setBusy(false);
    }
  }

  async function handleLinkDocument(doc: PortalPendingDocument) {
    if (!activeCase) return;
    setBusy(true);
    setError('');
    try {
      await linkFilingCaseDocument(activeCase.id, doc.id, doc.upload_purpose_code || 'OTHER_TAX_DOCUMENT');
      const refreshed = await fetchFilingCase(activeCase.id);
      setActiveCase(refreshed);
      emitToast({ kind: 'success', title: 'ITR Filing', message: `Linked ${doc.file_name} to filing case.` });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not link document.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveVersion() {
    if (!activeCase) return;
    setBusy(true);
    setError('');
    try {
      const parsed = JSON.parse(formDataJson) as Record<string, unknown>;
      const sourceIds = (activeCase.documents || []).map(d => d.document_id);
      await saveFilingDataVersion(activeCase.id, parsed, sourceIds);
      const refreshed = await fetchFilingCase(activeCase.id);
      setActiveCase(refreshed);
      emitToast({ kind: 'success', title: 'ITR Filing', message: 'Saved new filing data version.' });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save filing version.');
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove() {
    if (!activeCase || !activeCase.current_version) return;
    setBusy(true);
    setError('');
    try {
      await approveFilingCase(activeCase.id, activeCase.current_version);
      const refreshed = await fetchFilingCase(activeCase.id);
      setActiveCase(refreshed);
      emitToast({ kind: 'success', title: 'ITR Filing', message: `Approved version v${activeCase.current_version}.` });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not approve filing case.');
    } finally {
      setBusy(false);
    }
  }

  async function handleReject() {
    if (!activeCase || rejectReason.trim().length < 3) {
      setError('Enter a rejection reason (at least 3 characters).');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await rejectFilingCase(activeCase.id, rejectReason.trim());
      const refreshed = await fetchFilingCase(activeCase.id);
      setActiveCase(refreshed);
      setRejectReason('');
      emitToast({ kind: 'info', title: 'ITR Filing', message: 'Filing version rejected.' });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reject filing case.');
    } finally {
      setBusy(false);
    }
  }

  async function handleExport() {
    if (!activeCase) return;
    setBusy(true);
    setError('');
    try {
      const exported = await exportApprovedFilingCase(activeCase.id);
      setExportPreview(exported);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not export approved filing.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page" style={{ display: 'grid', gap: 16 }}>
      <div className="page-header">
        <div>
          <span className="section-kicker">CA FILING WORKSPACE</span>
          <h1>ITR-1 &amp; ITR-2 Filing Cases</h1>
        </div>
      </div>

      {error && (
        <div className="extract-message error" role="alert">
          <Icon name="x" size={14} /> {error}
        </div>
      )}

      <section className="card">
        <div className="card-h">
          <div>
            <span className="section-kicker">NEW CASE</span>
            <h2>Start or select an ITR filing case</h2>
          </div>
          {loading && <span className="chip blue">Loading registry…</span>}
        </div>
        <div className="card-b" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
          <label>
            <span>Client</span>
            <select value={clientId} onChange={e => setClientId(e.target.value)} disabled={busy}>
              <option value="">Select client…</option>
              {s.clients.map(c => (
                <option key={c.id} value={c.id}>{c.name} ({c.pan || 'No PAN'})</option>
              ))}
            </select>
          </label>
          <label>
            <span>ITR Form</span>
            <select value={formCode} onChange={e => setFormCode(e.target.value as 'ITR1' | 'ITR2')} disabled={busy}>
              <option value="ITR1">ITR-1 (Sahaj)</option>
              <option value="ITR2">ITR-2</option>
            </select>
          </label>
          <label>
            <span>Assessment Year</span>
            <select value={assessmentYear} onChange={e => setAssessmentYear(e.target.value)} disabled={busy}>
              {SUPPORTED_ASSESSMENT_YEARS.map(yr => (
                <option key={yr} value={yr}>{assessmentYearLabel(yr)}</option>
              ))}
            </select>
          </label>
          <div style={{ display: 'flex', alignItems: 'flex-end' }}>
            <button type="button" className="btn pri" onClick={() => void handleCreateCase()} disabled={busy || !clientId}>
              <Icon name="check" size={14} /> Create Filing Case
            </button>
          </div>
        </div>
      </section>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 16 }}>
        <section className="card">
          <div className="card-h">
            <div>
              <span className="section-kicker">PORTAL QUEUE</span>
              <h2>Pending portal documents ({pendingDocs.length})</h2>
            </div>
          </div>
          <div className="card-b" style={{ display: 'grid', gap: 8 }}>
            {pendingDocs.length === 0 ? (
              <p className="muted">No portal documents awaiting filing review.</p>
            ) : pendingDocs.map(doc => (
              <div key={doc.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 8, border: '1px solid var(--border)', borderRadius: 8 }}>
                <div>
                  <b>{doc.file_name}</b>
                  <div className="muted" style={{ fontSize: 12 }}>{doc.upload_purpose_code || doc.category} · {doc.status}</div>
                </div>
                <button type="button" className="btn sm" disabled={!activeCase || busy} onClick={() => void handleLinkDocument(doc)}>
                  Link to Case
                </button>
              </div>
            ))}
          </div>
        </section>

        <section className="card">
          <div className="card-h">
            <div>
              <span className="section-kicker">CASE REVIEW</span>
              <h2>{activeCase ? `${activeCase.form_code} · AY ${activeCase.assessment_year}` : 'No active case selected'}</h2>
            </div>
            {activeCase && <span className="chip amber">{activeCase.status}</span>}
          </div>
          <div className="card-b" style={{ display: 'grid', gap: 12 }}>
            {!activeCase ? (
              <p className="muted">Create a filing case above to link documents, save versions, approve, or export. Schema fields loaded: {fields.length}.</p>
            ) : (
              <>
                <div className="muted" style={{ fontSize: 12 }}>
                  Linked docs: {activeCase.documents?.length || 0} · Current version: v{activeCase.current_version || 0} · Approved: {activeCase.approved_version ? `v${activeCase.approved_version}` : 'None'}
                </div>
                <label>
                  <span>Filing Data JSON (validated against {formCode} AY {assessmentYear})</span>
                  <textarea className="mono" rows={8} value={formDataJson} onChange={e => setFormDataJson(e.target.value)} disabled={busy} />
                </label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  <button type="button" className="btn pri" onClick={() => void handleSaveVersion()} disabled={busy}>Save Version</button>
                  <button type="button" className="btn" onClick={() => void handleApprove()} disabled={busy || !activeCase.current_version}>Approve v{activeCase.current_version || 0}</button>
                  <button type="button" className="btn gh" onClick={() => void handleExport()} disabled={busy || !activeCase.approved_version}>Export Approved</button>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input type="text" placeholder="Rejection reason…" value={rejectReason} onChange={e => setRejectReason(e.target.value)} disabled={busy} />
                  <button type="button" className="btn gh" onClick={() => void handleReject()} disabled={busy || !activeCase.current_version}>Reject</button>
                </div>
                {exportPreview && (
                  <pre className="mono" style={{ fontSize: 11, maxHeight: 200, overflow: 'auto', padding: 8, border: '1px solid var(--border)', borderRadius: 8 }}>
                    {JSON.stringify(exportPreview, null, 2)}
                  </pre>
                )}
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
