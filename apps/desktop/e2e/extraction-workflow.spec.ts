import { test, expect, type Page, type Route } from '@playwright/test';

const API_ORIGIN = 'https://api.getorvexa.in';
const clientId = 'client-e2e-1';
const documentId = 'document-e2e-1';

const user = {
  id: 'ca-e2e-1',
  name: 'E2E CA',
  email: 'e2e@example.test',
  onboardingComplete: true,
};

const extractedData = {
  pan: 'ABCDE1234F',
  name: 'Example Taxpayer',
  assessment_year: '2026-27',
  form_name: 'ITR-1',
  salary_gross: 850000,
  total_income: 700000,
  ded_80c: 100000,
  tds_total: 85000,
  official_sections: {
    PersonalInfo: { PAN: 'ABCDE1234F', DOB: '1990-04-15' },
  },
};

async function json(route: Route, body: unknown, status = 200) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

async function installApiFixtures(page: Page, formCode: 'ITR1' | 'ITR2') {
  let reviewSession: {
    id: string;
    client_id: string;
    status: 'active' | 'completed' | 'cancelled';
    items: Array<Record<string, unknown>>;
  } | null = null;
  let queueOrder = 0;

  await page.route(`${API_ORIGIN}/api/v1/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace('/api/v1', '');

    if (path === '/extraction/review-sessions/active' && request.method() === 'GET') {
      return json(route, { success: true, source: 'e2e', data: reviewSession });
    }
    if (path === '/extraction/review-sessions' && request.method() === 'POST') {
      reviewSession = {
        id: 'review-session-e2e-1',
        client_id: String(request.postDataJSON().clientId),
        status: 'active',
        items: [],
      };
      return json(route, { success: true, source: 'e2e', data: reviewSession }, 201);
    }
    if (path.endsWith('/items') && request.method() === 'POST' && path.includes('/review-sessions/')) {
      const body = request.postDataJSON() as { items: Array<Record<string, unknown>> };
      const items = (body.items || []).map((item) => ({
        id: `review-item-e2e-${++queueOrder}`,
        session_id: reviewSession?.id,
        document_id: item.documentId || null,
        queue_order: queueOrder,
        source_kind: item.sourceKind,
        file_name: item.fileName,
        category: item.category,
        assessment_year: item.assessmentYear || null,
        status: item.documentId ? 'queued' : 'waiting_upload',
        document: null,
        extractionEnvelope: null,
      }));
      if (reviewSession) reviewSession.items.push(...items);
      return json(route, { success: true, source: 'e2e', data: items }, 201);
    }
    if (path.includes('/review-sessions/') && path.includes('/items/') && request.method() === 'PATCH') {
      const itemId = path.split('/items/').at(-1) || '';
      const item = reviewSession?.items.find((value) => value.id === itemId);
      if (!item) return json(route, { success: false, message: 'Queue item not found.' }, 404);
      const update = request.postDataJSON() as { status: string; documentId?: string };
      item.status = update.status;
      if (update.documentId) item.document_id = update.documentId;
      if (update.status === 'ready_for_review') {
        item.document = { extracted_data: { ...extractedData } };
        item.extractionEnvelope = {
          warnings: [{ message: 'Verify the taxpayer name against the source document.' }],
          overall_score: { review_score: 0.84 },
        };
      }
      if (update.status === 'approved' && reviewSession?.items.every((entry) => ['approved', 'cancelled'].includes(String(entry.status)))) {
        reviewSession = null;
      }
      return json(route, { success: true, source: 'e2e', data: item });
    }
    if (path.startsWith('/extraction/review-sessions/') && request.method() === 'DELETE') {
      reviewSession = null;
      return json(route, { success: true, source: 'e2e', data: null });
    }
    if (path === '/auth/me') {
      return json(route, { success: true, source: 'e2e', user });
    }
    if (path === '/clients' && request.method() === 'GET') {
      return json(route, {
        success: true,
        source: 'e2e',
        data: [{ id: clientId, name: 'Example Client', pan: 'ABCDE1234F', svc: ['ITR1'] }],
      });
    }
    if (path.includes('/documents/tree')) {
      return json(route, { success: true, source: 'e2e', data: [] });
    }
    if (path === '/documents' && request.method() === 'GET') {
      return json(route, { success: true, source: 'e2e', data: [] });
    }
    if (path === '/whatsapp/messages') {
      return json(route, { success: true, source: 'e2e', data: [] });
    }
    if (path === '/compliance/tasks') {
      return json(route, { success: true, source: 'e2e', data: [] });
    }
    if (path === '/documents' && request.method() === 'POST') {
      const body = request.postDataJSON() as { fileName: string };
      return json(route, {
        success: true,
        source: 'e2e',
        data: {
          id: documentId,
          client_id: clientId,
          file_name: body.fileName,
          category: formCode,
          status: 'Pending',
        },
      }, 201);
    }
    if (path === '/extraction/process' && request.method() === 'POST') {
      return json(route, {
        success: true,
        source: 'e2e',
        message: 'Document extracted. Review all values before use.',
        data: {
          id: documentId,
          extracted_data: { ...extractedData, form_name: formCode === 'ITR2' ? 'ITR-2' : 'ITR-1' },
          extraction_envelope: {
            warnings: [{ message: 'Verify the taxpayer name against the source document.' }],
            overall_score: { review_score: 0.84 },
          },
        },
      });
    }
    if (path === `/documents/${documentId}/file`) {
      return route.fulfill({
        status: 200,
        contentType: 'application/pdf',
        body: Buffer.from('%PDF-1.4\n% E2E fixture\n'),
      });
    }
    if (path === `/documents/${documentId}/verify` && request.method() === 'POST') {
      return json(route, {
        success: true,
        source: 'e2e',
        data: { id: documentId, status: 'Verified', extraction_status: 'approved' },
      });
    }

    return json(route, { success: true, source: 'e2e', data: [] });
  });
}

async function completeExtractionWorkflow(
  page: Page,
  formCode: 'ITR1' | 'ITR2',
  formLabel: string,
  fileName: string,
  nextFileName?: string,
) {
  await page.addInitScript(({ session }) => {
    localStorage.setItem('taxflow_session', JSON.stringify(session));
  }, { session: { user, token: 'e2e-token', refreshToken: 'e2e-refresh-token' } });
  await installApiFixtures(page, formCode);

  await page.goto('/');
  await expect(page.getByRole('banner').getByText('Dashboard')).toBeVisible({ timeout: 15_000 });
  const tourSkip = page.getByRole('button', { name: 'Skip for now' });
  if (await tourSkip.isVisible()) await tourSkip.click();

  await page.getByRole('button', { name: 'Invoice Extraction' }).click();
  await expect(page.getByText('Configure extraction')).toBeVisible();
  await expect(page.getByText('Example Client')).toBeVisible();

  await page.getByRole('button', { name: `${formLabel} Structured fields` }).click();
  const fileInput = page.locator('input[type="file"]').first();
  const firstFile = {
    name: fileName,
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\n% E2E fixture\n'),
  };
  await fileInput.setInputFiles(nextFileName ? [
    firstFile,
    {
      name: nextFileName,
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4\n% E2E fixture 2\n'),
    },
  ] : firstFile);
  await expect(page.getByText(fileName, { exact: true })).toBeVisible();
  if (nextFileName) await expect(page.getByText(nextFileName, { exact: true })).toBeVisible();

  await page.getByRole('button', { name: /Upload & extract/i }).click();
  await expect(page.getByText('Extracted data')).toBeVisible();
  await expect(page.getByText('ABCDE1234F', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: /Review & approve/i }).click();
  await expect(page.getByText('Check and correct values')).toBeVisible();
  await expect(page.getByText('AI review signals')).toBeVisible();
  await expect(page.getByText(/Verify the taxpayer name/)).toBeVisible();
  await expect(page.getByText('Original file')).toBeVisible();
  await expect(page.getByText(fileName, { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Review & approve' }).click();
  if (nextFileName) {
    await expect(page.getByText(nextFileName, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Review & approve' }).click();
  }
  await expect(page.getByText('Configure extraction')).toBeVisible();
  await expect(page.getByText('Review saved')).toBeVisible();
}

test('CA can upload, extract, review, preview, and approve an ITR-1 document', async ({ page }) => {
  await completeExtractionWorkflow(page, 'ITR1', 'ITR-1 (Sahaj)', 'itr1-ay2026.pdf');
});

test('CA can upload, extract, review, preview, and approve an ITR-2 document', async ({ page }) => {
  await completeExtractionWorkflow(page, 'ITR2', 'ITR-2', 'itr2-ay2026.pdf');
});

test('CA is advanced to the next queued document after approving the current file', async ({ page }) => {
  await completeExtractionWorkflow(page, 'ITR1', 'ITR-1 (Sahaj)', 'itr1-first.pdf', 'itr1-next.pdf');
});
