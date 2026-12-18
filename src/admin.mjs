// Admin API for the local web console (account login / check-in / settings)
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve, isAbsolute } from 'node:path';
import { logger } from './logger.mjs';
import { normalizeAccount, saveConfig } from './config.mjs';
import {
  startDeviceLogin,
  pollDeviceLogin,
  checkinStatus,
  claimDailyCheckin,
  getUserCredits,
  listModels,
  refreshToken,
  decodeJwtSub
} from './workbuddy.mjs';
import { configureClash, getClashStatus } from './clash.mjs';

const LOGIN_TTL_MS = 10 * 60 * 1000;

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

async function readJsonBody(req) {
  const raw = await new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 1024 * 1024) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { throw new Error('请求格式错误（JSON 解析失败）'); }
}

function friendlyError(e) {
  const code = e?.code;
  const msg = e?.message || String(e);
  if (e?.name === 'AbortError' || /aborted|timeout/i.test(msg)) return '请求超时，请检查网络或配置代理';
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|fetch failed|socket|other side closed/i.test(msg)) return '网络连接失败，请检查网络或代理设置';
  if (code === 'REFRESH_FAILED' || e?.status === 401 || e?.status === 403) return '登录已失效，请重新点击「授权登录」';
  if (code === 'NO_REFRESH_TOKEN') return '缺少 refreshToken，请重新授权登录';
  if (code === 'LOGIN_START_FAILED') return msg || '无法连接官方登录服务，请稍后再试';
  if (e?.upstreamCode === 11140) return '账号被限制使用（11140），请联系官方或更换账号';
  if (e?.upstreamCode === 12153) return '会话已失效，请重新授权登录';
  return msg;
}

function previewToken(t) {
  if (!t) return '';
  const s = String(t);
  if (s.length <= 12) return '••••••';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function sanitizeProxy(proxyUrl) {
  const p = String(proxyUrl || '').trim();
  if (!p) return null;
  let u;
  try { u = new URL(p); } catch { throw new Error('代理地址格式不正确，应类似 http://127.0.0.1:7890'); }
  if (!['http:', 'https:', 'socks:', 'socks5:'].includes(u.protocol)) {
    throw new Error('代理地址仅支持 http / https / socks5');
  }
  return p;
}

// ── refreshToken share code (WKBD1.<base64url(JSON)>) & text parsing ──
function normalizeEdition(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return null;
  if (['ai', 'intl', 'international', 'global', '海外', '国际', '国际版', 'workbuddy.ai'].includes(s)) return 'ai';
  if (['cn', 'china', '国内', '国内版', 'workbuddy.cn', 'codebuddy.cn'].includes(s)) return 'cn';
  return null;
}

function normalizeShareEntry(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const rt = String(obj.refreshToken ?? obj.refresh_token ?? obj.rt ?? '').trim();
  if (!rt) return null;
  const edition = normalizeEdition(obj.edition ?? obj.variant ?? obj.version) || 'ai';
  const label = String(obj.label ?? obj.name ?? obj.remark ?? '').trim().slice(0, 60);
  const principal = String(obj.principal ?? obj.uid ?? obj.userId ?? '').trim() || null;
  const domain = String(obj.domain ?? '').trim() || null;
  return { label, edition, domain, principal, refreshToken: rt };
}

function parseShareInput(text) {
  const raw = String(text || '');
  const entries = [];
  const errors = [];

  // 1) WKBD1 share codes anywhere in the text
  const codeMatches = [...raw.matchAll(/WKBD1\.([A-Za-z0-9_-]+)/g)];
  for (const m of codeMatches) {
    let json;
    try {
      json = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
    } catch {
      throw new Error('分享码解析失败（内容不完整或已损坏），请重新复制完整的 WKBD1. 开头分享码');
    }
    const list = Array.isArray(json) ? json : (Array.isArray(json.accounts) ? json.accounts : [json]);
    for (const item of list) {
      const e = normalizeShareEntry(item);
      if (e) entries.push(e);
    }
  }
  if (entries.length) return { entries, errors };

  // 2) Plain JSON
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let json;
    try { json = JSON.parse(trimmed); } catch { throw new Error('JSON 解析失败，请检查内容是否完整'); }
    const list = Array.isArray(json) ? json : (Array.isArray(json.accounts) ? json.accounts : [json]);
    for (const item of list) {
      const e = normalizeShareEntry(item);
      if (e) entries.push(e);
    }
    if (entries.length) return { entries, errors };
    throw new Error('JSON 里没有找到 refreshToken 字段');
  }

  // 3) Line format: 版本|备注名|refreshToken|用户ID
  raw.split(/\r?\n/).forEach((line, idx) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const parts = t.split(/[|｜]/).map(p => p.trim());
    const n = parts.length;
    let edition = null;
    let label = '';
    let refreshToken = '';
    let principal = null;
    if (n === 1) {
      refreshToken = parts[0];
    } else if (n === 2) {
      const ed = normalizeEdition(parts[0]);
      if (ed) { edition = ed; refreshToken = parts[1]; }
      else { label = parts[0]; refreshToken = parts[1]; }
    } else if (n === 3) {
      edition = normalizeEdition(parts[0]);
      if (!edition) { errors.push(`第 ${idx + 1} 行：第一段应为版本（ai/cn/国际/国内），实际为「${parts[0]}」`); return; }
      label = parts[1];
      refreshToken = parts[2];
    } else if (n === 4) {
      edition = normalizeEdition(parts[0]);
      if (!edition) { errors.push(`第 ${idx + 1} 行：第一段应为版本（ai/cn/国际/国内），实际为「${parts[0]}」`); return; }
      label = parts[1];
      refreshToken = parts[2];
      principal = parts[3] || null;
    } else {
      errors.push(`第 ${idx + 1} 行：字段过多（最多 4 段：版本|备注名|refreshToken|用户ID）`);
      return;
    }
    refreshToken = refreshToken.trim();
    if (!refreshToken) { errors.push(`第 ${idx + 1} 行：缺少 refreshToken`); return; }
    entries.push({
      label: String(label || '').trim().slice(0, 60),
      edition: edition || 'ai',
      domain: null,
      principal,
      refreshToken
    });
  });
  return { entries, errors };
}

export function createAdmin({ cfg, store, getScheduler, restartScheduler }) {
  const runtime = new Map();   // accountId -> last known status
  const loginSessions = new Map();

  function rt(id) {
    if (!runtime.has(id)) runtime.set(id, {});
    return runtime.get(id);
  }

  function recordResult(id, res) {
    const r = rt(id);
    r.lastCheckinAt = Date.now();
    r.lastCheckinOk = res.ok !== false;
    r.lastMessage = res.message || '';
    r.lastCredit = res.credit ?? null;
    if (res.ok && (res.claimed || res.already)) r.todayCheckedIn = true;
    if (res.status) {
      r.todayCheckedIn = res.status.todayCheckedIn === true;
      r.streakDays = res.status.streakDays;
      r.dailyCredit = res.status.dailyCredit;
      r.todayCredit = res.status.todayCredit;
      r.statusAt = Date.now();
    }
    return { accountId: id, ...res };
  }

  function publicAccount(a) {
    return {
      id: a.id,
      label: a.label,
      edition: a.edition,
      domain: a.domain,
      enabled: a.enabled !== false,
      principal: a.principal || '',
      proxyUrl: a.credentials?.proxyUrl || '',
      clashNode: a.credentials?.clashNode || '',
      checkin: { ...a.checkin },
      hasRefreshToken: !!a.credentials?.refreshToken,
      hasAccessToken: !!a.credentials?.accessToken,
      tokenExpiresAtMs: a.credentials?.expiresAtMs || null,
      refreshTokenPreview: previewToken(a.credentials?.refreshToken),
      accessTokenPreview: previewToken(a.credentials?.accessToken),
      runtime: runtime.get(a.id) || {}
    };
  }

  async function ensureFresh(account, { force = false } = {}) {
    const c = account.credentials || {};
    const need = force || !c.accessToken || (c.expiresAtMs && c.expiresAtMs - Date.now() < 3600 * 1000);
    if (!need) return account;
    if (!c.refreshToken) throw { code: 'NO_REFRESH_TOKEN', message: '缺少 refreshToken' };
    const updated = await store.refresh(account.id);
    rt(account.id).tokenRefreshedAt = Date.now();
    return updated;
  }

  async function runCheckin(account) {
    const id = account.id;
    let current;
    try {
      current = await ensureFresh(account);
    } catch (e) {
      return recordResult(id, { ok: false, message: friendlyError(e) });
    }

    // 1. preflight status (refresh once on auth failure)
    let status = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { status = await checkinStatus(current); break; }
      catch (e) {
        const authIssue = e?.status === 401 || e?.status === 403 || e?.upstreamCode === 12153;
        if (attempt === 0 && authIssue && current.credentials?.refreshToken) {
          try { current = await ensureFresh(current, { force: true }); continue; }
          catch (e2) { return recordResult(id, { ok: false, message: friendlyError(e2) }); }
        }
        if (authIssue) return recordResult(id, { ok: false, message: friendlyError(e) });
        break;
      }
    }

    if (status) {
      const r = rt(id);
      r.todayCheckedIn = status.todayCheckedIn;
      r.streakDays = status.streakDays;
      r.dailyCredit = status.dailyCredit;
      r.todayCredit = status.todayCredit;
      r.statusAt = Date.now();
      if (status.todayCheckedIn) {
        return recordResult(id, {
          ok: true,
          already: true,
          credit: status.todayCredit,
          message: `今日已签到${status.streakDays ? ` · 连续 ${status.streakDays} 天` : ''}`,
          status
        });
      }
      if (!status.active) {
        return recordResult(id, { ok: true, notAvailable: true, message: '官方签到活动当前未开放', status });
      }
    }

    // 2. claim
    try {
      const result = await claimDailyCheckin(current);
      if (result.already) {
        return recordResult(id, { ok: true, already: true, credit: result.credit, message: '今日已签到', result });
      }
      if (result.notAvailable) {
        return recordResult(id, { ok: true, notAvailable: true, message: '官方签到活动当前未开放', result });
      }
      let after = null;
      try { after = await checkinStatus(current); } catch {}
      const credit = result.credit ?? after?.todayCredit ?? null;
      rt(id).todayCheckedIn = true;
      return recordResult(id, {
        ok: true,
        claimed: true,
        credit,
        message: `签到成功${credit != null ? `，获得 ${credit} 积分` : ''}`,
        result,
        status: after
      });
    } catch (e) {
      return recordResult(id, { ok: false, message: friendlyError(e) });
    }
  }

  async function queryStatus(account) {
    const id = account.id;
    let current;
    try {
      current = await ensureFresh(account);
    } catch (e) {
      return { ok: false, message: friendlyError(e) };
    }
    let status = null;
    try {
      status = await checkinStatus(current);
    } catch (e) {
      const authIssue = e?.status === 401 || e?.status === 403 || e?.upstreamCode === 12153;
      if (authIssue && current.credentials?.refreshToken) {
        try {
          current = await ensureFresh(current, { force: true });
          status = await checkinStatus(current);
        } catch (e2) {
          return { ok: false, message: friendlyError(e2) };
        }
      } else {
        return { ok: false, message: friendlyError(e) };
      }
    }
    const r = rt(id);
    r.todayCheckedIn = status.todayCheckedIn;
    r.streakDays = status.streakDays;
    r.dailyCredit = status.dailyCredit;
    r.todayCredit = status.todayCredit;
    r.statusAt = Date.now();

    let credits = null;
    let creditsError = null;
    try {
      const c = await getUserCredits(current);
      credits = c.total;
      r.creditsTotal = c.total;
      r.creditsAt = Date.now();
    } catch (e) {
      creditsError = friendlyError(e);
    }
    return { ok: true, status, credits, creditsError };
  }

  function pruneLoginSessions() {
    const now = Date.now();
    for (const [id, s] of loginSessions) {
      if (now - s.createdAt > LOGIN_TTL_MS * 3) loginSessions.delete(id);
    }
  }

  function recordSchedulerEvent(accountId, event) {
    if (!event) return;
    const r = rt(accountId);
    if (event.type === 'refreshed') {
      r.tokenRefreshedAt = Date.now();
      return;
    }
    if (event.type === 'already') {
      recordResult(accountId, { ok: true, already: true, message: '自动任务：今日已签到' });
      return;
    }
    if (event.type === 'claimed') {
      const result = event.result || {};
      if (result.already) recordResult(accountId, { ok: true, already: true, message: '自动任务：今日已签到' });
      else if (result.notAvailable) recordResult(accountId, { ok: true, notAvailable: true, message: '自动任务：签到活动未开放' });
      else {
        const credit = result.credit ?? null;
        recordResult(accountId, {
          ok: true,
          claimed: true,
          credit,
          message: `自动任务：签到成功${credit != null ? `，获得 ${credit} 积分` : ''}`
        });
      }
      return;
    }
    if (event.type === 'refresh_failed' || event.type === 'claim_failed') {
      recordResult(accountId, { ok: false, message: `自动任务失败：${friendlyError(event.error)}` });
    }
  }

  async function handle(req, res, url) {
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/admin/')) return false;

    try {
      // ── Overview ──
      if (req.method === 'GET' && pathname === '/api/admin/overview') {
        const accounts = store.list();
        json(res, 200, {
          ok: true,
          version: '0.1.0',
          configPath: cfg.path,
          dataDir: cfg.dataDir,
          server: { host: cfg.server.host, port: cfg.server.port, apiKey: cfg.server.apiKey || '' },
          scheduler: { ...cfg.scheduler },
          schedulerRunning: Boolean(getScheduler()),
          openaiBase: `http://${cfg.server.host}:${cfg.server.port}/v1`,
          accounts: accounts.map(publicAccount),
          now: Date.now()
        });
        return true;
      }

      // ── Settings ──
      if (req.method === 'PUT' && pathname === '/api/admin/settings') {
        const body = await readJsonBody(req);
        const prevHost = cfg.server.host;
        const prevPort = cfg.server.port;
        const prevDataDir = cfg.dataDir;

        if (body.server && typeof body.server === 'object') {
          const host = String(body.server.host ?? cfg.server.host).trim();
          if (!host) throw new Error('监听地址不能为空');
          const port = Number(body.server.port ?? cfg.server.port);
          if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1-65535 的整数');
          cfg.server.host = host;
          cfg.server.port = port;
          if (body.server.apiKey !== undefined) {
            const key = String(body.server.apiKey ?? '').trim();
            cfg.server.apiKey = key || null;
          }
        }

        if (body.scheduler && typeof body.scheduler === 'object') {
          const s = body.scheduler;
          const num = (v, name, min, max) => {
            const n = Number(v);
            if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} 需在 ${min}-${max} 之间`);
            return Math.round(n);
          };
          if (s.enabled !== undefined) cfg.scheduler.enabled = !!s.enabled;
          if (s.defaultHour !== undefined) cfg.scheduler.defaultHour = num(s.defaultHour, '默认签到小时', 0, 23);
          if (s.defaultMinute !== undefined) cfg.scheduler.defaultMinute = num(s.defaultMinute, '默认签到分钟', 0, 59);
          if (s.jitterMinutes !== undefined) cfg.scheduler.jitterMinutes = num(s.jitterMinutes, '随机浮动分钟', 0, 180);
          if (s.retryMinutes !== undefined) cfg.scheduler.retryMinutes = num(s.retryMinutes, '失败重试间隔', 1, 1440);
          if (s.startupCheckin !== undefined) cfg.scheduler.startupCheckin = !!s.startupCheckin;
          if (s.timezone !== undefined) {
            const tz = String(s.timezone).trim() || 'Asia/Shanghai';
            try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new Error('时区格式不正确，例如 Asia/Shanghai'); }
            cfg.scheduler.timezone = tz;
          }
        }

        if (body.dataDir !== undefined) {
          const dir = String(body.dataDir || '').trim();
          if (!dir) throw new Error('数据目录不能为空');
          cfg.dataDir = isAbsolute(dir) ? dir : resolve(dirname(cfg.path), dir);
          await mkdir(cfg.dataDir, { recursive: true, mode: 0o700 });
        }

        await saveConfig(cfg);
        restartScheduler?.(false);
        logger.info(`[admin] settings saved (host=${cfg.server.host}, port=${cfg.server.port}, scheduler=${cfg.scheduler.enabled})`);
        json(res, 200, {
          ok: true,
          restartRequired: cfg.server.host !== prevHost || cfg.server.port !== prevPort || cfg.dataDir !== prevDataDir,
          server: { host: cfg.server.host, port: cfg.server.port, apiKey: cfg.server.apiKey || '' },
          scheduler: { ...cfg.scheduler },
          schedulerRunning: Boolean(getScheduler()),
          dataDir: cfg.dataDir
        });
        return true;
      }

      // ── Save / create account ──
      if (req.method === 'POST' && pathname === '/api/admin/accounts') {
        const body = await readJsonBody(req);
        const existing = body.id ? store.get(String(body.id)) : null;
        if (body.id && !existing) throw new Error('要修改的账号不存在');

        const edition = body.edition === 'cn' ? 'cn' : 'ai';
        const defaultDomain = edition === 'ai' ? 'www.workbuddy.ai' : 'www.workbuddy.cn';
        const domain = String(body.domain || '').trim() || defaultDomain;
        const label = String(body.label || '').trim().slice(0, 60) || existing?.label || (edition === 'ai' ? 'WorkBuddy 国际版' : 'WorkBuddy 国内版');

        let refreshTokenNew = body.refreshToken !== undefined ? String(body.refreshToken || '').trim() : '';
        let accessTokenNew = body.accessToken !== undefined ? String(body.accessToken || '').trim() : '';
        const refreshToken = refreshTokenNew || existing?.credentials?.refreshToken || null;
        const accessToken = accessTokenNew || existing?.credentials?.accessToken || null;
        if (!refreshToken && !accessToken) throw new Error('请填写 refreshToken，或直接使用上方的「授权登录」自动获取');

        let expiresAtMs = existing?.credentials?.expiresAtMs || null;
        if (refreshTokenNew || accessTokenNew) {
          expiresAtMs = body.expiresAtMs !== undefined && body.expiresAtMs !== null && body.expiresAtMs !== ''
            ? Number(body.expiresAtMs) : null;
        } else if (body.expiresAtMs !== undefined && body.expiresAtMs !== null && body.expiresAtMs !== '') {
          expiresAtMs = Number(body.expiresAtMs);
        }

        let proxyUrl;
        try { proxyUrl = body.proxyUrl !== undefined ? sanitizeProxy(body.proxyUrl) : (existing?.credentials?.proxyUrl || null); }
        catch (e) { throw new Error(e.message); }
        const clashNode = body.clashNode !== undefined
          ? (String(body.clashNode || '').trim().slice(0, 200) || null)
          : (existing?.credentials?.clashNode || null);

        const hour = body.checkin?.hour ?? existing?.checkin?.hour ?? cfg.scheduler.defaultHour;
        const minute = body.checkin?.minute ?? existing?.checkin?.minute ?? cfg.scheduler.defaultMinute;
        const jitter = body.checkin?.jitterMinutes ?? existing?.checkin?.jitterMinutes ?? cfg.scheduler.jitterMinutes;
        if (!Number.isFinite(Number(hour)) || Number(hour) < 0 || Number(hour) > 23) throw new Error('签到小时需在 0-23 之间');
        if (!Number.isFinite(Number(minute)) || Number(minute) < 0 || Number(minute) > 59) throw new Error('签到分钟需在 0-59 之间');
        if (!Number.isFinite(Number(jitter)) || Number(jitter) < 0 || Number(jitter) > 180) throw new Error('随机浮动分钟需在 0-180 之间');

        let id = existing?.id;
        if (!id) {
          const base = `wb-${edition === 'ai' ? 'intl' : 'cn'}`;
          let n = 1;
          while (store.get(`${base}-${String(n).padStart(2, '0')}`)) n++;
          id = `${base}-${String(n).padStart(2, '0')}`;
        }

        const account = normalizeAccount({
          id,
          label,
          edition,
          domain,
          enabled: body.enabled !== undefined ? body.enabled !== false : (existing ? existing.enabled : true),
          principal: body.principal !== undefined ? String(body.principal || '').trim() || null : (existing?.principal || null),
          refreshToken,
          accessToken,
          expiresAtMs: expiresAtMs && Number.isFinite(Number(expiresAtMs)) ? Number(expiresAtMs) : null,
          proxyUrl,
          clashNode,
          checkin: {
            enabled: body.checkin?.enabled !== undefined ? body.checkin.enabled !== false : (existing?.checkin?.enabled !== false),
            hour: Number(hour),
            minute: Number(minute),
            jitterMinutes: Number(jitter)
          }
        }, 0, cfg.scheduler);

        await store.upsert(account);
        await saveConfig(cfg);
        restartScheduler?.(false);
        logger.info(`[admin] account saved: ${account.id} (${account.label})`);
        json(res, 200, { ok: true, account: publicAccount(store.get(account.id) || account) });
        return true;
      }

      // ── Delete account ──
      const delMatch = pathname.match(/^\/api\/admin\/accounts\/([^/]+)$/);
      if (req.method === 'DELETE' && delMatch) {
        const id = decodeURIComponent(delMatch[1]);
        if (!store.get(id)) { json(res, 404, { ok: false, error: '账号不存在' }); return true; }
        await store.remove(id);
        runtime.delete(id);
        await saveConfig(cfg);
        restartScheduler?.(false);
        logger.info(`[admin] account removed: ${id}`);
        json(res, 200, { ok: true });
        return true;
      }

      // ── Per-account actions ──
      const actMatch = pathname.match(/^\/api\/admin\/accounts\/([^/]+)\/(checkin|status|refresh)$/);
      if (req.method === 'POST' && actMatch) {
        const id = decodeURIComponent(actMatch[1]);
        const action = actMatch[2];
        const account = store.get(id);
        if (!account) { json(res, 404, { ok: false, error: '账号不存在' }); return true; }

        if (action === 'checkin') {
          const result = await runCheckin(account);
          json(res, 200, { ok: result.ok !== false, result });
          return true;
        }
        if (action === 'status') {
          const result = await queryStatus(account);
          json(res, result.ok ? 200 : 502, { ok: result.ok, ...result });
          return true;
        }
        if (action === 'refresh') {
          try {
            const updated = await ensureFresh(account, { force: true });
            json(res, 200, { ok: true, message: 'Token 已刷新', account: publicAccount(store.get(id) || updated) });
          } catch (e) {
            json(res, 502, { ok: false, error: friendlyError(e) });
          }
          return true;
        }
      }

      // ── Available models (aggregated across enabled accounts) ──
      if (req.method === 'GET' && pathname === '/api/admin/models') {
        const accounts = store.list().filter(a => a.enabled);
        const map = new Map();
        const errors = [];
        for (const acc of accounts) {
          try {
            let current = acc;
            const c = current.credentials || {};
            const stale = !c.accessToken || (c.expiresAtMs && c.expiresAtMs - Date.now() < 3600 * 1000);
            if (stale && c.refreshToken) current = await store.refresh(acc.id);
            let list = await listModels(current);
            if (!list.length && current.credentials?.refreshToken) {
              current = await store.refresh(acc.id);
              list = await listModels(current);
            }
            if (!list.length) {
              errors.push({ accountId: acc.id, label: acc.label, error: '未获取到模型（登录可能已失效，请重新授权）' });
              continue;
            }
            for (const m of list) {
              if (!map.has(m.id)) map.set(m.id, { ...m, accounts: [] });
              map.get(m.id).accounts.push(acc.id);
            }
          } catch (e) {
            errors.push({ accountId: acc.id, label: acc.label, error: friendlyError(e) });
          }
        }
        const models = [...map.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
        json(res, 200, { ok: true, models, errors });
        return true;
      }

      // ── Export refreshToken share code ──
      if (req.method === 'GET' && pathname === '/api/admin/accounts/export') {
        const accounts = store.list().filter(a => a.credentials?.refreshToken);
        if (!accounts.length) throw new Error('没有可导出的账号（账号缺少 refreshToken，请先授权登录）');
        const payload = {
          v: 1,
          exportedAt: new Date().toISOString(),
          accounts: accounts.map(a => ({
            label: a.label,
            edition: a.edition,
            domain: a.domain,
            principal: a.principal || '',
            refreshToken: a.credentials.refreshToken
          }))
        };
        const code = `WKBD1.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
        const text = [
          '# WorkBuddy 账号分享码（复制下方 WKBD1. 开头的整行，粘贴到对方管理页面的「导入 refreshToken」即可）',
          '# 警告：分享码包含登录凭据，请只分享给信任的人；对方导入后可使用你的账号额度',
          code
        ].join('\n');
        json(res, 200, {
          ok: true,
          count: accounts.length,
          code,
          text,
          accounts: accounts.map(a => ({ id: a.id, label: a.label, edition: a.edition }))
        });
        return true;
      }

      // ── Import refreshToken (share code / JSON / line format) ──
      if (req.method === 'POST' && pathname === '/api/admin/accounts/import') {
        const body = await readJsonBody(req);
        const { entries, errors: parseErrors } = parseShareInput(body.text);
        if (!entries.length) {
          throw new Error(parseErrors[0] || '没有解析到 refreshToken，请检查粘贴内容是否符合分享码或逐行格式');
        }
        let imported = 0;
        let updated = 0;
        let failed = 0;
        const results = [];
        for (const entry of entries) {
          const edition = entry.edition === 'cn' ? 'cn' : 'ai';
          const domain = entry.domain || (edition === 'ai' ? 'www.workbuddy.ai' : 'www.workbuddy.cn');
          try {
            const probe = normalizeAccount({
              edition, domain, refreshToken: entry.refreshToken, principal: entry.principal || null
            }, 0, cfg.scheduler);
            let refreshed;
            try {
              refreshed = await refreshToken(probe);
            } catch (e) {
              const msg = e?.code === 'REFRESH_FAILED' ? 'refreshToken 无效或已过期' : friendlyError(e);
              throw new Error(`校验 refreshToken 失败：${msg}`);
            }
            const newRefresh = refreshed.credentials?.refreshToken || entry.refreshToken;
            const accessToken = refreshed.credentials?.accessToken || null;
            const expiresAtMs = refreshed.credentials?.expiresAtMs || null;
            const principal = entry.principal || decodeJwtSub(accessToken) || null;

            const all = store.list();
            const existing = all.find(a => a.credentials?.refreshToken
              && (a.credentials.refreshToken === entry.refreshToken || a.credentials.refreshToken === newRefresh))
              || (principal ? all.find(a => a.principal === principal && a.edition === edition) : null);
            let id = existing?.id;
            if (!id) {
              const base = `wb-${edition === 'ai' ? 'intl' : 'cn'}`;
              let n = 1;
              while (store.get(`${base}-${String(n).padStart(2, '0')}`)) n++;
              id = `${base}-${String(n).padStart(2, '0')}`;
            }
            const label = entry.label || existing?.label
              || `WorkBuddy ${edition === 'ai' ? '国际版' : '国内版'} ${id.slice(-2)}`;
            const account = normalizeAccount({
              id,
              label,
              edition,
              domain: refreshed.domain || domain,
              enabled: existing ? existing.enabled !== false : true,
              principal: principal || existing?.principal || null,
              refreshToken: newRefresh,
              accessToken,
              expiresAtMs,
              proxyUrl: existing?.credentials?.proxyUrl || null,
              clashNode: existing?.credentials?.clashNode || null,
              checkin: existing?.checkin || { enabled: true }
            }, 0, cfg.scheduler);
            await store.upsert(account);
            if (existing) updated++; else imported++;
            results.push({
              ok: true,
              action: existing ? 'updated' : 'imported',
              accountId: id,
              label,
              message: existing ? '已更新现有账号' : '已导入新账号'
            });
          } catch (e) {
            failed++;
            results.push({
              ok: false,
              action: 'failed',
              label: entry.label || '',
              refreshTokenPreview: previewToken(entry.refreshToken),
              message: friendlyError(e)
            });
          }
        }
        if (imported || updated) {
          await saveConfig(cfg);
          restartScheduler?.(false);
        }
        logger.info(`[admin] import refreshToken: imported=${imported}, updated=${updated}, failed=${failed}`);
        json(res, 200, { ok: true, imported, updated, failed, parseErrors, results });
        return true;
      }

      // ── Clash settings & node list ──
      if (req.method === 'GET' && pathname === '/api/admin/clash') {
        const st = await getClashStatus();
        json(res, 200, { ok: true, ...st });
        return true;
      }
      if (req.method === 'PUT' && pathname === '/api/admin/clash') {
        const body = await readJsonBody(req);
        const next = { ...cfg.clash };
        if (body.enabled !== undefined) next.enabled = body.enabled === true;
        if (body.subscriptionUrl !== undefined) {
          const v = String(body.subscriptionUrl || '').trim();
          if (v) {
            let u;
            try { u = new URL(v); } catch { throw new Error('订阅地址格式不正确，应以 http:// 或 https:// 开头'); }
            if (!['http:', 'https:'].includes(u.protocol)) throw new Error('订阅地址仅支持 http / https');
          }
          next.subscriptionUrl = v;
        }
        if (body.controllerUrl !== undefined) {
          const v = String(body.controllerUrl || '').trim();
          if (v) {
            let u;
            try { u = new URL(v); } catch { throw new Error('控制接口地址格式不正确，应类似 http://127.0.0.1:9097'); }
            if (!['http:', 'https:'].includes(u.protocol)) throw new Error('控制接口地址仅支持 http / https');
          }
          next.controllerUrl = v;
        }
        if (body.controllerSecret !== undefined) next.controllerSecret = String(body.controllerSecret || '').trim().slice(0, 200);
        if (body.groupName !== undefined) next.groupName = String(body.groupName || '').trim().slice(0, 100);
        if (body.proxyUrl !== undefined) {
          let p;
          try { p = sanitizeProxy(body.proxyUrl); } catch (e) { throw new Error(e.message); }
          next.proxyUrl = p || '';
        }
        cfg.clash = { ...cfg.clash, ...next };
        configureClash(cfg.clash);
        await saveConfig(cfg);
        logger.info(`[admin] clash settings saved (enabled=${cfg.clash.enabled}, group=${cfg.clash.groupName || 'auto'})`);
        const st = await getClashStatus();
        json(res, 200, { ok: true, ...st });
        return true;
      }

      // ── Check-in all ──
      if (req.method === 'POST' && pathname === '/api/admin/checkin-all') {
        const results = [];
        for (const account of store.list().filter(a => a.enabled)) {
          const result = await runCheckin(account);
          results.push(result);
        }
        json(res, 200, { ok: true, results });
        return true;
      }

      // ── Device login: start ──
      if (req.method === 'POST' && pathname === '/api/admin/login/start') {
        const body = await readJsonBody(req);
        const edition = body.edition === 'cn' ? 'cn' : 'ai';
        let proxyUrl;
        try { proxyUrl = sanitizeProxy(body.proxyUrl); } catch (e) { throw new Error(e.message); }
        const clashNode = String(body.clashNode || '').trim().slice(0, 200) || null;
        const started = await startDeviceLogin({ edition, proxyUrl, clashNode });
        pruneLoginSessions();
        const id = randomUUID();
        loginSessions.set(id, {
          id,
          state: started.state,
          edition,
          domain: started.domain,
          proxyUrl,
          clashNode,
          label: String(body.label || '').trim().slice(0, 60),
          createdAt: Date.now(),
          lastPollAt: 0,
          status: 'pending'
        });
        json(res, 200, { ok: true, loginId: id, authUrl: started.authUrl, edition, domain: started.domain });
        return true;
      }

      // ── Device login: poll ──
      if (req.method === 'GET' && pathname === '/api/admin/login/poll') {
        const id = url.searchParams.get('id') || '';
        const s = loginSessions.get(id);
        if (!s) { json(res, 404, { ok: false, status: 'expired', error: '授权会话不存在或已过期，请重新点击授权登录' }); return true; }
        if (s.status === 'ready') { json(res, 200, { ok: true, status: 'ready', ...s.result }); return true; }
        if (s.status === 'error') { json(res, 200, { ok: false, status: 'error', error: s.message }); return true; }
        if (Date.now() - s.createdAt > LOGIN_TTL_MS) {
          loginSessions.delete(id);
          json(res, 200, { ok: false, status: 'expired', error: '授权已超时，请重新点击授权登录' });
          return true;
        }
        if (Date.now() - s.lastPollAt < 900) { json(res, 200, { ok: true, status: 'waiting' }); return true; }
        s.lastPollAt = Date.now();

        let r;
        try {
          r = await pollDeviceLogin({ state: s.state, edition: s.edition, domain: s.domain, proxyUrl: s.proxyUrl, clashNode: s.clashNode });
        } catch (e) {
          s.status = 'error';
          s.message = friendlyError(e);
          logger.warn(`[login] poll failed: ${s.message}`);
          json(res, 200, { ok: false, status: 'error', error: s.message });
          return true;
        }
        if (r.status === 'waiting') { json(res, 200, { ok: true, status: 'waiting' }); return true; }
        if (r.status === 'expired') {
          loginSessions.delete(id);
          json(res, 200, { ok: false, status: 'expired', error: '授权已超时，请重新点击授权登录' });
          return true;
        }

        // ready — bind account (update existing one with same principal instead of duplicating)
        try {
          const existing = r.uid ? store.list().find(a => a.principal === r.uid && a.edition === s.edition) : null;
          let idAccount = existing?.id;
          if (!idAccount) {
            const base = `wb-${s.edition === 'ai' ? 'intl' : 'cn'}`;
            let n = 1;
            while (store.get(`${base}-${String(n).padStart(2, '0')}`)) n++;
            idAccount = `${base}-${String(n).padStart(2, '0')}`;
          }
          const label = s.label || existing?.label || r.nickname
            || `WorkBuddy ${s.edition === 'ai' ? '国际版' : '国内版'} ${idAccount.slice(-2)}`;
          const account = normalizeAccount({
            id: idAccount,
            label,
            edition: s.edition,
            domain: r.domain || s.domain,
            enabled: true,
            principal: r.uid || existing?.principal || null,
            refreshToken: r.refreshToken || existing?.credentials?.refreshToken || null,
            accessToken: r.accessToken,
            expiresAtMs: r.expiresAtMs,
            proxyUrl: s.proxyUrl || existing?.credentials?.proxyUrl || null,
            clashNode: s.clashNode || existing?.credentials?.clashNode || null,
            checkin: existing?.checkin || { enabled: true }
          }, 0, cfg.scheduler);

          await store.upsert(account);
          await saveConfig(cfg);
          restartScheduler?.(false);
          logger.info(`[login] authorized account ${account.id} (${account.label})`);

          const checkin = await runCheckin(store.get(account.id) || account);
          s.status = 'ready';
          s.result = { accountId: account.id, label: account.label, checkin };
          json(res, 200, { ok: true, status: 'ready', ...s.result });
        } catch (e) {
          s.status = 'error';
          s.message = friendlyError(e);
          json(res, 200, { ok: false, status: 'error', error: s.message });
        }
        return true;
      }

      // ── Device login: cancel ──
      if (req.method === 'POST' && pathname === '/api/admin/login/cancel') {
        const body = await readJsonBody(req);
        if (body.id) loginSessions.delete(String(body.id));
        json(res, 200, { ok: true });
        return true;
      }

      json(res, 404, { ok: false, error: `未知接口: ${pathname}` });
      return true;
    } catch (e) {
      logger.warn(`[admin] ${req.method} ${pathname} error: ${e.message || e.code}`);
      json(res, 400, { ok: false, error: friendlyError(e) });
      return true;
    }
  }

  return { handle, recordSchedulerEvent, runtime };
}
