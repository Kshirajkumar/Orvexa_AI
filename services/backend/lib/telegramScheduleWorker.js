const { supabase, isConnected } = require('../db/supabase');
const telegramRouter = require('../routes/telegram');
const { nextDailyRun } = require('./scheduleTime');
const { getNextWorkerPollDelay, getWorkerStartupDelay, isRetryableWorkerError, withWorkerClaimSlot } = require('./workerLoadControl');

const POLL_INTERVAL_MS = 15_000;
const MAX_IDLE_POLL_INTERVAL_MS = 60_000;
let pollTimer = null;
let startupTimer = null;
let polling = false;
let running = false;
let currentDelayMs = POLL_INTERVAL_MS;
let lastPollFailed = false;

async function finishSchedule(schedule, succeeded, errorMessage = null) {
  const nextRunAt = succeeded && schedule.repeat_mode === 'daily'
    ? nextDailyRun(schedule.local_time, schedule.timezone_name).toISOString()
    : null;
  const { error } = await supabase.rpc('finish_telegram_message_schedule', {
    p_schedule_id: schedule.id,
    p_succeeded: succeeded,
    p_error: errorMessage,
    p_next_run_at: nextRunAt,
  });
  if (error) throw error;
}

async function deliverSchedule(schedule) {
  const { data: client, error } = await supabase.from('clients')
    .select('id,user_id,name,email,status,telegram_chat_id')
    .eq('id', schedule.client_id)
    .eq('user_id', schedule.owner_user_id)
    .maybeSingle();
  if (error) throw error;
  if (!client) throw new Error('The scheduled client is no longer available to this account.');
  await telegramRouter.sendScheduledTelegramReminder(client, schedule);
}

async function processDueTelegramSchedules() {
  if (!isConnected || polling) return 0;
  polling = true;
  lastPollFailed = false;
  let processedCount = 0;
  try {
    const { data: schedules, error } = await withWorkerClaimSlot(() => supabase.rpc('claim_due_telegram_message_schedules', { p_limit: 20 }), 'claim_due_telegram_message_schedules');
    if (error) throw error;
    for (const schedule of schedules || []) {
      processedCount += 1;
      try {
        await deliverSchedule(schedule);
      } catch (error) {
        console.error(`[Schedule Worker] Telegram reminder ${schedule.id} failed:`, error.message);
        try {
          await finishSchedule(schedule, false, error.message);
        } catch (finishError) {
          console.error(`[Schedule Worker] Could not record failure for reminder ${schedule.id}:`, finishError.message);
        }
        continue;
      }
      try {
        await finishSchedule(schedule, true);
      } catch (error) {
        console.error(`[Schedule Worker] Telegram reminder ${schedule.id} was sent but its schedule status could not be saved:`, error.message);
      }
    }
  } catch (error) {
    lastPollFailed = true;
    if (!isRetryableWorkerError(error)) running = false;
    console.error('[Schedule Worker] Could not claim due Telegram reminders:', error.message);
  } finally {
    polling = false;
  }
  return processedCount;
}

function scheduleNextTelegramPoll() {
  if (!running) return;
  pollTimer = setTimeout(async () => {
    const processed = await processDueTelegramSchedules();
    currentDelayMs = getNextWorkerPollDelay({ processed, failed: lastPollFailed, currentDelayMs, baseDelayMs: POLL_INTERVAL_MS, maxDelayMs: MAX_IDLE_POLL_INTERVAL_MS });
    scheduleNextTelegramPoll();
  }, currentDelayMs);
  pollTimer.unref?.();
}

function startTelegramScheduleWorker() {
  if (running || pollTimer || !isConnected) return;
  running = true;
  currentDelayMs = POLL_INTERVAL_MS;
  startupTimer = setTimeout(() => {
    startupTimer = null;
    if (!running) return;
    void processDueTelegramSchedules().then((processed) => {
      currentDelayMs = getNextWorkerPollDelay({ processed, failed: lastPollFailed, currentDelayMs, baseDelayMs: POLL_INTERVAL_MS, maxDelayMs: MAX_IDLE_POLL_INTERVAL_MS });
      scheduleNextTelegramPoll();
    });
  }, getWorkerStartupDelay(POLL_INTERVAL_MS));
  startupTimer.unref?.();
  console.log('[Schedule Worker] Telegram reminder scheduler started (adaptive 15s-60s polling).');
}

function stopTelegramScheduleWorker() {
  running = false;
  if (startupTimer) clearTimeout(startupTimer);
  startupTimer = null;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

module.exports = {
  processDueTelegramSchedules,
  startTelegramScheduleWorker,
  stopTelegramScheduleWorker,
};
