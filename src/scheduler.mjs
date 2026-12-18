import { setTimeout as sleep } from 'node:timers/promises';
import { logger } from './logger.mjs';
import { claimDailyCheckin, refreshToken, checkinStatus } from './workbuddy.mjs';

// Simple cron-like daily scheduler with per-account jitter.
// Does NOT rely on node-cron — just setInterval + time-of-day check.

function dayKey(tz = 'Asia/Shanghai', d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function currentHourMinute(tz = 'Asia/Shanghai') {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()).split(':').map(Number);
  return { h: parts[0], m: parts[1] };
}

// Picks a random jitter minute in [-jitterMinutes, +jitterMinutes]
function scheduledTime(h, m, jitterMinutes) {
  const jitter = Math.floor(Math.random() * (jitterMinutes * 2 + 1)) - jitterMinutes;
  let totalMin = h * 60 + m + jitter;
  const dayOffset = Math.floor(totalMin / 1440);
  totalMin = ((totalMin % 1440) + 1440) % 1440;
  return { dayOffset, h: Math.floor(totalMin / 60), m: totalMin % 60 };
}

export function createScheduler(cfg, { onAccountCheckin, startup = true }) {
  const tz = cfg.scheduler.timezone || 'Asia/Shanghai';
  const state = new Map(); // accountId -> { lastDay, pendingNext, scheduled }
  let stopped = false;
  let timer = null;

  async function runCheckinForAccount(account) {
    if (!account.enabled || !account.checkin?.enabled) return;
    logger.info(`[checkin] Running for ${account.label} (${account.id})`);

    // 1. ensure accessToken is fresh — refresh first
    let current = account;
    if (!current.credentials?.accessToken || !current.credentials?.refreshToken) {
      logger.warn(`[checkin] ${account.label} missing tokens, skipping`);
      return;
    }
    try {
      // refresh if accessToken is near expiry (within 1h)
      const now = Date.now();
      const exp = current.credentials.expiresAtMs;
      if (!exp || exp - now < 3600 * 1000) {
        logger.debug(`[checkin] ${account.label} refreshing token…`);
        const updated = await refreshToken(current);
        // signal caller (index.mjs) to persist
        onAccountCheckin?.(account.id, { type: 'refreshed', account: updated });
        current = updated;
      }
    } catch (e) {
      logger.error(`[checkin] ${account.label} refresh failed:`, e.message || e.code);
      onAccountCheckin?.(account.id, { type: 'refresh_failed', error: e });
      return;
    }

    // 2. check preflight — if already claimed, skip
    try {
      const pre = await checkinStatus(current);
      if (pre.todayCheckedIn) {
        logger.info(`[checkin] ${account.label} already claimed today ✓`);
        onAccountCheckin?.(account.id, { type: 'already', account: current });
        state.get(account.id).lastDay = dayKey(tz);
        return;
      }
    } catch (e) {
      logger.warn(`[checkin] ${account.label} preflight failed (will try claim anyway):`, e.message || e.code);
    }

    // 3. claim
    try {
      const result = await claimDailyCheckin(current);
      if (result.already) {
        logger.info(`[checkin] ${account.label} already confirmed claimed ✓`);
      } else if (result.notAvailable) {
        logger.warn(`[checkin] ${account.label} activity not available`);
      } else {
        logger.info(`[checkin] ${account.label} SUCCESS (+${result.credit || '?'} credits)`);
      }
      onAccountCheckin?.(account.id, { type: 'claimed', result, account: current });
      state.get(account.id).lastDay = dayKey(tz);
    } catch (e) {
      logger.error(`[checkin] ${account.label} claim failed:`, e.message || e.code);
      onAccountCheckin?.(account.id, { type: 'claim_failed', error: e, account: current });
      // retry later
      const delay = (cfg.scheduler.retryMinutes || 30) * 60 * 1000;
      setTimeout(() => runCheckinForAccount(current), delay);
    }
  }

  function scheduleTick() {
    if (stopped) return;
    // schedule each account's next run once per day
    const today = dayKey(tz);
    for (const account of cfg.accounts) {
      const s = state.get(account.id) || { lastDay: null };
      state.set(account.id, s);

      // bootstrap next scheduled time if not set for today
      if (s.lastDay !== today) {
        // first pass or different day — schedule once
        const { h, m } = scheduledTime(
          account.checkin?.hour ?? cfg.scheduler.defaultHour,
          account.checkin?.minute ?? cfg.scheduler.defaultMinute,
          account.checkin?.jitterMinutes ?? cfg.scheduler.jitterMinutes ?? 30
        );
        // store next trigger as abs time-of-day
        const now = currentHourMinute(tz);
        const minuteOfDay = now.h * 60 + now.m;
        const target = h * 60 + m;
        const delayMs = (target - minuteOfDay) * 60 * 1000;
        if (delayMs > 0 && delayMs < 24 * 3600 * 1000) {
          logger.debug(`[scheduler] ${account.label} next checkin at ${h.toString().padStart(2,'0')}:${m.toString().padStart(2,'0')} (in ${Math.round(delayMs/60000)} min)`);
          s.pendingNext = setTimeout(() => runCheckinForAccount(account), delayMs);
        } else {
          // already passed today's window — run immediately (catch-up)
          logger.debug(`[scheduler] ${account.label} window passed, running catch-up now`);
          runCheckinForAccount(account);
          s.lastDay = today;
        }
      }
    }
    // recheck every 5 minutes
    timer = setTimeout(scheduleTick, 5 * 60 * 1000);
  }

  async function startupCheckin() {
    if (!cfg.scheduler.startupCheckin) return;
    // run all enabled accounts sequentially with small stagger
    for (const account of cfg.accounts) {
      if (!account.enabled || !account.checkin?.enabled) continue;
      await sleep(2000);
      runCheckinForAccount(account);
    }
  }

  function start() {
    stopped = false;
    logger.info(`[scheduler] Starting (tz=${tz}, ${cfg.accounts.filter(a => a.enabled && a.checkin?.enabled).length} accounts)`);
    scheduleTick();
    if (startup && cfg.scheduler.startupCheckin) {
      logger.info('[scheduler] Running startup check-in for all accounts…');
      startupCheckin();
    }
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    for (const s of state.values()) if (s.pendingNext) clearTimeout(s.pendingNext);
  }

  function triggerNow(accountId) {
    const account = cfg.accounts.find(a => a.id === accountId);
    if (account) {
      const s = state.get(account.id) || {};
      s.lastDay = null; // allow re-run today
      state.set(account.id, s);
      runCheckinForAccount(account);
    }
  }

  return { start, stop, triggerNow };
}
