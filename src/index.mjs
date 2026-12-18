#!/usr/bin/env node
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from './logger.mjs';
import { loadConfig } from './config.mjs';
import { createScheduler } from './scheduler.mjs';
import { createGateway } from './gateway.mjs';
import { createAdmin } from './admin.mjs';
import { refreshToken } from './workbuddy.mjs';
import { configureClash } from './clash.mjs';

// ────── Simple CLI ──────
const args = process.argv.slice(2);
const configPath = args.find(a => a.startsWith('--config='))?.slice(9) || process.env.WKBD_CONFIG;
const justCheckinOnce = args.includes('--checkin-once');
const noScheduler = args.includes('--no-scheduler');

// ────── Accounts store (in-memory + JSON file persistence) ──────
const accountFile = path => join(path, 'accounts.json');

async function loadAccounts(cfg) {
  const f = accountFile(cfg.dataDir);
  try {
    const raw = JSON.parse(await readFile(f, 'utf8'));
    // merge saved tokens into cfg accounts
    const saved = new Map(raw.map(a => [a.id, a]));
    return cfg.accounts.map(a => {
      const s = saved.get(a.id);
      return s ? { ...a, credentials: { ...a.credentials, ...s.credentials } } : a;
    });
  } catch {
    return cfg.accounts;
  }
}

async function persistAccounts(accounts, cfg) {
  try {
    await mkdir(cfg.dataDir, { recursive: true, mode: 0o700 });
    // Strip sensitive fields we don't want to persist but keep tokens
    const clean = accounts.map(a => ({
      id: a.id,
      principal: a.principal,
      domain: a.domain,
      edition: a.edition,
      credentials: {
        refreshToken: a.credentials.refreshToken,
        accessToken: a.credentials.accessToken,
        expiresAtMs: a.credentials.expiresAtMs,
        proxyUrl: a.credentials.proxyUrl,
        clashNode: a.credentials.clashNode
      }
    }));
    await writeFile(accountFile(cfg.dataDir), JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
  } catch (e) {
    logger.warn('[store] persist failed:', e.message);
  }
}

function createAccountsStore(cfg, initial) {
  let accounts = initial;
  cfg.accounts = accounts;
  let persistChain = Promise.resolve();

  function persist() {
    const snapshot = accounts;
    persistChain = persistChain
      .then(() => persistAccounts(snapshot, cfg))
      .catch(e => logger.warn('[store] persist failed:', e.message));
    return persistChain;
  }

  return {
    list() { return accounts; },
    get(id) { return accounts.find(a => a.id === id); },
    async refresh(id) {
      const idx = accounts.findIndex(a => a.id === id);
      if (idx < 0) throw new Error(`Account ${id} not found`);
      const updated = await refreshToken(accounts[idx]);
      accounts = accounts.map(a => a.id === id ? updated : a);
      cfg.accounts = accounts;
      persist();
      logger.info(`[store] ${id} token refreshed`);
      return updated;
    },
    async markDead(id) {
      accounts = accounts.map(a => a.id === id ? { ...a, credentials: { ...a.credentials, accessToken: null } } : a);
      cfg.accounts = accounts;
      persist();
      logger.warn(`[store] ${id} marked dead`);
    },
    async upsert(account) {
      const idx = accounts.findIndex(a => a.id === account.id);
      if (idx >= 0) {
        accounts = accounts.map(a => a.id === account.id ? { ...a, ...account, credentials: { ...a.credentials, ...account.credentials } } : a);
      } else {
        accounts = [...accounts, account];
      }
      cfg.accounts = accounts;
      persist();
      return accounts;
    },
    async remove(id) {
      accounts = accounts.filter(a => a.id !== id);
      cfg.accounts = accounts;
      persist();
      return accounts;
    }
  };
}

// ────── Boot ──────
async function main() {
  logger.setLevel(process.env.WKBD_LOG_LEVEL === 'debug' ? logger.LEVELS.debug : logger.LEVELS.info);
  logger.info('╔═══════════════════════════════════════════════════╗');
  logger.info('║       WKBD Daily Token — v0.1.0                   ║');
  logger.info('║  WorkBuddy Multi-Account Checkin + Reverse Proxy  ║');
  logger.info('╚═══════════════════════════════════════════════════╝');

  // 1. Load config
  const cfg = await loadConfig(configPath);
  configureClash(cfg.clash);
  logger.info(`[config] Loaded from ${cfg.path}`);
  logger.info(`[config] Data dir: ${cfg.dataDir}`);

  // 2. Load / hydrate accounts with persisted tokens
  const initial = await loadAccounts(cfg);
  const store = createAccountsStore(cfg, initial);

  // 3. Validate accounts
  const enabled = store.list().filter(a => a.enabled);
  logger.info(`[accounts] ${store.list().length} total, ${enabled.length} enabled`);
  for (const a of enabled) {
    logger.info(`  • ${a.label} (${a.id}) [${a.edition}] accessToken=${a.credentials.accessToken ? '✓' : '✗'} refreshToken=${a.credentials.refreshToken ? '✓' : '✗'}`);
  }

  // 4. CLI modes
  if (justCheckinOnce) {
    logger.info('[mode] One-shot checkin for all enabled accounts');
    // import inline to avoid loading scheduler overhead
    const { claimDailyCheckin, refreshToken, checkinStatus } = await import('./workbuddy.mjs');
    for (const account of enabled) {
      logger.info(`[checkin] ${account.label} …`);
      let current = account;
      if (account.credentials?.accessToken && account.credentials?.refreshToken) {
        try {
          if (!account.credentials.expiresAtMs || account.credentials.expiresAtMs - Date.now() < 3600*1000) {
            current = await refreshToken(account);
            await store.upsert(current);
            logger.info(`  token refreshed ✓`);
          }
        } catch (e) { logger.error(`  refresh failed:`, e.message || e.code); continue; }
      } else {
        logger.warn(`  missing tokens, skipping`);
        continue;
      }
      try {
        const pre = await checkinStatus(current);
        if (pre.todayCheckedIn) { logger.info(`  already claimed ✓`); continue; }
        const r = await claimDailyCheckin(current);
        logger.info(`  ${JSON.stringify(r)}`);
      } catch (e) { logger.error(`  claim failed:`, e.message || e.code); }
    }
    return;
  }

  // 5. Admin API + Gateway
  let scheduler;
  const onAccountCheckin = async (accountId, event) => {
    admin.recordSchedulerEvent(accountId, event);
    if (event.type === 'refreshed' && event.account) {
      await store.upsert(event.account);
    }
    // log other events but don't persist
  };

  function restartScheduler(startup = false) {
    if (scheduler) {
      scheduler.stop();
      scheduler = null;
    }
    if (!noScheduler && cfg.scheduler.enabled) {
      scheduler = createScheduler(cfg, { onAccountCheckin, startup });
      scheduler.start();
    } else {
      logger.info('[scheduler] disabled');
    }
  }

  const admin = createAdmin({
    cfg,
    store,
    getScheduler: () => scheduler,
    restartScheduler
  });

  const gateway = createGateway(cfg, { accountsStore: store, admin });
  gateway.start();

  // 6. Scheduler
  restartScheduler(true);

  // 7. Graceful shutdown
  const shutdown = async (sig) => {
    logger.info(`[signal] ${sig} — shutting down…`);
    if (scheduler) scheduler.stop();
    await gateway.stop();
    await logger.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // 8. Print help hints
  logger.info('');
  logger.info('Commands:');
  logger.info(`  http://localhost:${cfg.server.port}/                  — 管理页面（推荐，小白友好）`);
  logger.info(`  http://localhost:${cfg.server.port}/health           — health check`);
  logger.info('  GET  http://localhost:<port>/v1/models   — list available models (all accounts)');
  logger.info('  POST http://localhost:<port>/v1/chat/completions — chat, auto-rotates accounts');
  logger.info('');
  logger.info('OpenCode / any OpenAI-compatible client:');
  logger.info(`  Base URL : http://${cfg.server.host}:${cfg.server.port}/v1`);
  logger.info(`  API Key  : ${cfg.server.apiKey || '(none, add server.apiKey to config)'}`);
  logger.info(`  Model    : <model-id> (auto-rotates accounts)  or  <account-id>/<model-id> to pin`);
}

main().catch(e => {
  logger.error('[fatal]', e);
  process.exit(1);
});
