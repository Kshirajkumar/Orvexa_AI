import type {
  Bill, ChatMsg, CheckItem, Client, FilingTask, InvoiceDoc, LogEntry, Reminder, VaultFile,
} from '../types';
import { ago, MON, MONTH_FULL } from '../lib/format';

const clientNames = [
  'Aarav Mehta', 'Nisha Kulkarni', 'Kabir Shah', 'Ira Nair', 'Rohan Iyer',
  'Mira Desai', 'Arjun Rao', 'Anaya Kapoor', 'Dev Malhotra', 'Tara Menon',
  'Neil Bhatia', 'Diya Joshi', 'Vihaan Sethi', 'Riya Chawla', 'Reyansh Pillai',
  'Sana Khanna', 'Aditya Bose', 'Myra Reddy', 'Kian Verma', 'Aditi Gill',
  'Ishaan Shetty', 'Kiara Anand', 'Arnav Jain', 'Zoya Fernandes', 'Dhruv Sood',
  'Saanvi Patel', 'Veer Narang', 'Avni Ghosh', 'Yuvaan Dutta', 'Meera Thomas',
  'Ayaan Mukherjee', 'Pari Khandelwal', "Neil D'Souza", 'Anvi Prasad', 'Rehan Arora',
];

const cities = ['Mumbai', 'Pune', 'Bengaluru', 'Chennai', 'Hyderabad', 'Ahmedabad', 'Delhi'];
const services = [['GST', 'Income Tax'], ['GST', 'TDS'], ['Income Tax'], ['GST', 'Income Tax', 'TDS']];
const dayFromNow = (offset: number) => new Date(Date.now() + offset * 24 * 60 * 60 * 1000);

export const CLIENTS: Client[] = clientNames.map((name, index) => {
  const sequence = String(index + 1).padStart(4, '0');
  return {
    id: `demo-client-${sequence}`,
    name,
    entityType: index % 4 === 0 ? 'Private Limited' : index % 3 === 0 ? 'Partnership' : 'Individual',
    short: name.split(' ').map(part => part[0]).join('').slice(0, 3).toUpperCase(),
    city: cities[index % cities.length],
    country: 'India',
    countryId: 'IN',
    cur: 'INR',
    gstin: `DEMO-GST-${sequence}`,
    pan: `DEMO-PAN-${sequence}`,
    svc: services[index % services.length],
    filingTypes: services[index % services.length],
    contact: `client${sequence}@example.test`,
    phone: `+91 00000 ${sequence}`,
    fee: 3500 + (index % 8) * 750,
    tone: 'Professional',
    alias: [],
  };
});

export const DOCS: InvoiceDoc[] = CLIENTS.flatMap((client, clientIndex) =>
  Array.from({ length: 2 }, (_, documentIndex) => {
    const sequence = clientIndex * 2 + documentIndex + 1;
    const status = (['queued', 'review', 'extracted', 'approved'] as const)[sequence % 4];
    return {
      id: `demo-invoice-${String(sequence).padStart(4, '0')}`,
      client: client.id,
      kind: documentIndex === 0 ? 'Sales' : 'Purchase',
      party: documentIndex === 0 ? `${client.name} Trading` : `Sample Supplier ${String(clientIndex + 1).padStart(2, '0')}`,
      gstin: `DEMO-GST-${String(clientIndex + 1).padStart(4, '0')}`,
      no: `INV-${String(2026000 + sequence)}`,
      date: ago(sequence % 60),
      taxable: 12500 + sequence * 137,
      rate: sequence % 3 === 0 ? 5 : 18,
      src: (['Upload', 'Email', 'WhatsApp'] as const)[sequence % 3],
      status,
      low: status === 'review' ? 'taxable' : null,
      hand: status === 'approved',
      running: false,
      got: ago(sequence % 18),
      conf: { party: 0.96, gstin: 0.92, no: 0.97, date: 0.94, taxable: status === 'review' ? 0.68 : 0.93 },
    };
  })
);

export const FILES: VaultFile[] = CLIENTS.flatMap((client, clientIndex) =>
  Array.from({ length: 3 }, (_, fileIndex) => {
    const sequence = clientIndex * 3 + fileIndex + 1;
    return {
      id: `demo-file-${String(sequence).padStart(4, '0')}`,
      client: client.id,
      year: 2026,
      mo: (clientIndex + fileIndex) % 12,
      bucket: (['Raw', 'Extracted', 'Generated'] as const)[fileIndex],
      name: [
        `sales-register-${String(clientIndex + 1).padStart(2, '0')}.pdf`,
        `gst-summary-${String(clientIndex + 1).padStart(2, '0')}.json`,
        `compliance-checklist-${String(clientIndex + 1).padStart(2, '0')}.xlsx`,
      ][fileIndex],
      size: 128 + sequence * 7,
      at: ago(sequence % 45),
      src: 'Demo workspace',
      docId: `demo-invoice-${String(clientIndex * 2 + 1).padStart(4, '0')}`,
    };
  })
);

export const TPL = [
  { id: 'docs', name: 'GST documents request', cat: 'Utility', body: 'Hello {name}, this is a demo reminder to add your {period} sales and purchase records.', protected: true },
  { id: 'pending', name: 'Missing document', cat: 'Utility', body: 'Hi {name}, the {doc} for {period} is still marked as pending in this demo workspace.', protected: true },
  { id: 'fee', name: 'Fee payment due', cat: 'Utility', body: 'Hi {name}, sample fee invoice {inv} for {amt} is due on {feedue}.' },
  { id: 'filed', name: 'Workflow completed', cat: 'Utility', body: 'Hello {name}, the sample {filing} workflow is complete. This is demo data only.' },
  { id: 'itr', name: 'ITR documents', cat: 'Utility', body: 'Hello {name}, the sample workspace is waiting for your Form 16 and investment records.' },
];

export const STEPS: Record<string, string[]> = {
  GST: ['Collect sales & purchase documents', 'Extract & verify invoices', 'Reconcile with GSTR-2B', 'Prepare return', 'Client approval', 'File & pay'],
  TDS: ['Collect payment details', 'Compute TDS', 'Prepare challan', 'Client approval', 'File & pay'],
  ITR: ['Collect Form 16 / 26AS', 'Compute income', 'Review computation', 'Client approval', 'File & e-verify'],
  ROC: ['Collect financials', 'Prepare forms', 'Director sign-off', 'File with MCA'],
  VAT: ['Collect invoices', 'Extract & verify', 'Prepare VAT return', 'Client approval', 'Submit'],
  Audit: ['Data request', 'Fieldwork', 'Draft report', 'Management review', 'Sign & file'],
  Books: ['Collect bank statements', 'Categorise transactions', 'Reconcile', 'Review', 'Close month'],
};

export const TASKS: FilingTask[] = CLIENTS.flatMap((client, index) =>
  Array.from({ length: 2 }, (_, offset) => ({
    id: `demo-task-${String(index * 2 + offset + 1).padStart(4, '0')}`,
    client: client.id,
    name: offset === 0 ? 'GSTR-3B' : 'ITR document review',
    cat: offset === 0 ? 'GST' : 'Income Tax',
    due: dayFromNow(offset === 0 ? (index % 12) - 5 : (index % 30) + 1),
    steps: [true, index % 3 !== 0, index % 4 === 0, false],
  }))
);

export const REMINDERS: Reminder[] = CLIENTS.slice(0, 14).map((client, index) => ({
  id: `demo-reminder-${String(index + 1).padStart(3, '0')}`,
  client: client.id,
  tpl: index % 2 ? 'pending' : 'docs',
  at: dayFromNow(index - 4),
  repeat: index % 3 === 0 ? 'Weekly' : 'Once',
  approve: index % 3 === 0,
  status: index % 5 === 0 ? 'sent' : 'scheduled',
  text: `Demo reminder for ${client.name}: please review the sample compliance items.`,
}));

export const BILLS: Bill[] = CLIENTS.slice(0, 22).map((client, index) => ({
  no: `DEMO-${String(202600 + index)}`,
  client: client.id,
  desc: 'Monthly practice services (sample)',
  amt: client.fee,
  due: dayFromNow(index - 8),
  status: index % 4 === 0 ? 'paid' : index % 5 === 0 ? 'overdue' : 'pending',
}));

export const CHECKS: Record<string, CheckItem[]> = Object.fromEntries(
  CLIENTS.map((client, index) => [client.id, [
    { n: 'Engagement letter', ok: index % 4 !== 0 },
    { n: 'Identity documents', ok: index % 3 !== 0 },
    { n: 'Current period records', ok: index % 5 !== 0 },
  ]])
);

export function seedThreads(): Record<string, ChatMsg[]> {
  return Object.fromEntries(CLIENTS.slice(0, 18).map((client, index) => [client.id, [
    { id: index * 2 + 1, f: 'cl', t: `Hello, I added the sample ${index % 2 ? 'bank statement' : 'invoice'} to the demo workspace.`, at: ago(index + 1), st: 'read' },
    { id: index * 2 + 2, f: 'me', t: 'Thanks — the sample document is ready for review.', at: ago(index), st: 'delivered' },
  ]]));
}

export const GEN = [
  { id: 'gstr1', name: 'GSTR-1', file: 'GSTR-1', desc: 'Outward supplies summary (demo)', ext: 'json', svc: 'GST' },
  { id: 'gstr3b', name: 'GSTR-3B', file: 'GSTR-3B', desc: 'Monthly summary return (demo)', ext: 'json', svc: 'GST' },
  { id: 'recon', name: 'GSTR-2B reconciliation', file: 'GSTR-2B_Recon', desc: 'Purchase invoices matched against sample data', ext: 'xlsx', svc: 'GST' },
  { id: 'itr', name: 'ITR computation', file: 'ITR_Computation', desc: 'Sample income and tax workings', ext: 'xlsx', svc: 'ITR' },
  { id: 'vat', name: 'VAT return workings', file: 'VAT_Workings', desc: 'Sample VAT box totals', ext: 'xlsx', svc: 'VAT' },
  { id: 'reg', name: 'Sales & purchase register', file: 'Register', desc: 'Sample invoice-wise register', ext: 'xlsx', svc: '*' },
];

export const INITIAL_LOG: LogEntry[] = [
  { at: ago(0), ic: 'spark', t: 'Welcome to the Orvexa interactive demo workspace' },
  { at: ago(1), ic: 'check', t: 'Sample client records and workflows are ready' },
];

export { MONTH_FULL, MON };
