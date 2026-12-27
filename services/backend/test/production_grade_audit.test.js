const test = require('node:test');
const assert = require('node:assert/strict');

const { checkExtractionReadiness } = require('../lib/extractionReadiness');
const {
  clearEmailTemplateCache,
  processWebsiteEmailOutboxBatch,
} = require('../lib/websiteEmailOutboxWorker');

test('checkExtractionReadiness short-circuits without DB or storage probes when circuit is open', async () => {
  let dbCalls = 0;
  let storageCalls = 0;
  const mockSupabase = {
    from: () => {
      dbCalls += 1;
      throw new Error('Should not query DB when circuit is open');
    },
    storage: {
      getBucket: () => {
        storageCalls += 1;
        throw new Error('Should not query Storage when circuit is open');
      },
    },
  };

  const result = await checkExtractionReadiness({
    supabase: mockSupabase,
    isConnected: true,
    workerReady: true,
    bucketName: 'taxflow-intake',
    queueEnabled: true,
    isCircuitOpen: () => true,
  });

  assert.equal(result.status, 'unavailable');
  assert.equal(result.dependencies.database, 'unavailable');
  assert.equal(result.dependencies.storage, 'unavailable');
  assert.equal(dbCalls, 0);
  assert.equal(storageCalls, 0);
});

test('websiteEmailOutboxWorker caches website_email_templates across multiple jobs', async () => {
  clearEmailTemplateCache();
  let templateQueries = 0;
  let completedJobs = 0;

  const jobs = [
    { id: 'job-1', recipient_email: 'a@example.com', template_key: 'waitlist_confirm', template_variables: { name: 'A' } },
    { id: 'job-2', recipient_email: 'b@example.com', template_key: 'waitlist_confirm', template_variables: { name: 'B' } },
    { id: 'job-3', recipient_email: 'c@example.com', template_key: 'waitlist_confirm', template_variables: { name: 'C' } },
  ];

  const mockDb = {
    rpc: async (name) => {
      if (name === 'claim_website_email_outbox') return { data: jobs, error: null };
      if (name === 'complete_website_email_outbox') {
        completedJobs += 1;
        return { data: true, error: null };
      }
      return { data: null, error: null };
    },
    from: (table) => {
      if (table === 'website_email_templates') {
        templateQueries += 1;
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: {
                subject: 'Hi {{name}}',
                html_template: '<p>Hi {{name}}</p>',
                text_template: 'Hi {{name}}',
                is_active: true,
              },
              error: null,
            }),
          }),
        }),
      };
    },
  };

  const result = await processWebsiteEmailOutboxBatch({
    database: mockDb,
    emailSender: async () => ({ success: true, source: 'resend', id: 'msg-1' }),
    resendConfigured: () => true,
    senderConfigurationIssue: () => '',
  });

  assert.equal(result.processed, 3);
  assert.equal(completedJobs, 3);
  // Only 1 DB lookup for all 3 emails sharing the same template.
  assert.equal(templateQueries, 1);
});
