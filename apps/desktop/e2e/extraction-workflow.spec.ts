import { test, expect, type Page, type Route } from '@playwright/test';

const API_ORIGIN = 'https://orvexa-ai-8vbc.onrender.com';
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
  await page.route(`${API_ORIGIN}/api/v1/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace('/api/v1', '');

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
      return json(route, {
        success: true,
        source: 'e2e',
        data: {
          id: documentId,
          client_id: clientId,
          file_name: formCode === 'ITR2' ? 'itr2-ay2026.pdf' : 'itr1-ay2026.pdf',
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
  await fileInput.setInputFiles({
    name: fileName,
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\n% E2E fixture\n'),
  });
  await expect(page.getByText(fileName, { exact: true })).toBeVisible();

  await page.getByRole('button', { name: /Upload & extract/i }).click();
  await expect(page.getByText('Extracted data')).toBeVisible();
  await expect(page.getByText('ABCDE1234F', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: /Review & approve/i }).click();
  await expect(page.getByText('Check and correct values')).toBeVisible();
  await expect(page.getByText('AI review signals')).toBeVisible();
  await expect(page.getByText(/Verify the taxpayer name/)).toBeVisible();
  await expect(page.getByText('Original file')).toBeVisible();

  await page.getByRole('button', { name: 'Review & approve' }).click();
  await expect(page.getByText('Review complete')).toBeVisible();
}

test('CA can upload, extract, review, preview, and approve an ITR-1 document', async ({ page }) => {
  await completeExtractionWorkflow(page, 'ITR1', 'ITR-1 (Sahaj)', 'itr1-ay2026.pdf');
});

test('CA can upload, extract, review, preview, and approve an ITR-2 document', async ({ page }) => {
  await completeExtractionWorkflow(page, 'ITR2', 'ITR-2', 'itr2-ay2026.pdf');
});
