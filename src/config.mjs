import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname, isAbsolute } from 'node:path';
import { homedir } from 'node:os';

function expandPath(p, base) {
  let s = String(p).replace(/^~(?=[\\/]|$)/, homedir());
  return isAbsolute(s) ? s : resolve(base ?? process.cwd(), s);
}

const DEFAULTS = {
  server: {
    host: '127.0.0.1',
    port: 7890,
    apiKey: null,        // set in config; null = no auth (LAN-only)
    adminToken: null
  },
  scheduler: {
    enabled: true,
    // each account can override its own window
    defaultHour: 10,
    defaultMinute: 0,
    jitterMinutes: 30,      // random ± jitter per account
    timezone: 'Asia/Shanghai',
    retryMinutes: 30,
    startupCheckin: true     // check all on startup
  },
  dataDir: null,            // default: <config-dir>/data
  accounts: [],             // see example.config.json
  routes: [{
    id: 'default',
    enabled: true,
    // no per-route models — we auto-discover from WorkBuddy /v3/config
  }]
};

export async function loadConfig(path) {
  if (!path) {
    // look for config.wkbd.json in cwd, then ~/.wkbd/config.json
    const candidates = [
      'config.wkbd.json',
      'wkbd.config.json',
      'wkbd_daily_token.json',
      expandPath('~/.wkbd/config.json')
    ];
    for (const c of candidates) {
      try {
        await readFile(c, 'utf8');
        path = c; break;
      } catch {}
    }
    if (!path) path = expandPath('~/.wkbd/config.json');
  }
  const full = expandPath(path);
  let raw = {};
  try {
    raw = JSON.parse((await readFile(full, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (e) {
    if (e.code === 'ENOENT') {
      // create empty config
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, JSON.stringify(DEFAULTS, null, 2) + '\n');
      return { ...DEFAULTS, path: full, dataDir: expandPath('~/.wkbd/data') };
    }
    throw new Error(`Failed to parse config ${full}: ${e.message}`);
  }

  // merge
  const cfg = {
    server: { ...DEFAULTS.server, ...(raw.server || {}) },
    scheduler: { ...DEFAULTS.scheduler, ...(raw.scheduler || {}) },
    dataDir: raw.dataDir ? expandPath(raw.dataDir, dirname(full)) : expandPath('~/.wkbd/data'),
    accounts: raw.accounts || [],
    routes: raw.routes || DEFAULTS.routes,
    path: full
  };

  // normalize accounts
  cfg.accounts = cfg.accounts.map((a, idx) => {
    const edition = ['global', 'intl', 'ai'].includes(a.edition || a.variant) ? 'ai' : (a.edition || 'cn');
    const domain = edition === 'ai'
      ? (a.domain || 'www.workbuddy.ai')
      : (a.domain || 'www.workbuddy.cn');
    return {
      id: a.id || `account-${idx}`,
      label: a.label || a.id || `Account ${idx+1}`,
      edition,
      domain,
      enabled: a.enabled !== false,
      principal: a.principal || a.uid || null,
      credentials: {
        refreshToken: a.refreshToken || a.credentials?.refreshToken || null,
        accessToken: a.accessToken || a.credentials?.accessToken || null,
        proxyUrl: a.proxyUrl || a.credentials?.proxyUrl || null,
        expiresAtMs: a.expiresAtMs || a.credentials?.expiresAtMs || null
      },
      checkin: {
        enabled: a.checkin?.enabled !== false,
        hour: a.checkin?.hour ?? cfg.scheduler.defaultHour,
        minute: a.checkin?.minute ?? cfg.scheduler.defaultMinute,
        jitterMinutes: a.checkin?.jitterMinutes ?? cfg.scheduler.jitterMinutes
      }
    };
  });

  if (cfg.dataDir) await mkdir(cfg.dataDir, { recursive: true, mode: 0o700 });

  return cfg;
}

export async function saveAccount(cfg, account) {
  // reload from disk to preserve comments/order, but we just write JSON
  const raw = { server: cfg.server, scheduler: cfg.scheduler, accounts: cfg.accounts, routes: cfg.routes };
  await writeFile(cfg.path, JSON.stringify(raw, null, 2) + '\n');
}
