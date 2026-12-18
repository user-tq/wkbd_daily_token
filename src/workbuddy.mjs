// WorkBuddy International (workbuddy.ai) & CN (workbuddy.cn / codebuddy.cn)
// API client — extracted from dsh-credit-hub provider-buddy.mjs
// Depends ONLY on Node built-ins (fetch, node:crypto, node:timers/promises).

// ProxyAgent from undici — for per-account proxyUrl support (static import, undici is tiny and commonly bundled)
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { randomUUID } from 'node:crypto';
import { acquireClashNode } from './clash.mjs';

// ────────────────────────────────────────────────────────────────────────────
// Domain helpers
// ────────────────────────────────────────────────────────────────────────────
function isInternational(domain) {
  const d = (domain || '').toLowerCase();
  return d.endsWith('.workbuddy.ai') || d === 'workbuddy.ai'
      || d.endsWith('.codebuddy.ai') || d === 'codebuddy.ai';
}

// Chat origin is separate from billing origin only for domestic CN
// — Domestic: billing=codebuddy.cn, chat=copilot.tencent.com
// — Intl AI:  billing=chat=workbuddy.ai (or codebuddy.ai if that's the domain)
export function endpoints(account) {
  const d = account.domain || (account.edition === 'ai' ? 'www.workbuddy.ai' : 'www.workbuddy.cn');
  const global = isInternational(d);
  return {
    global,
    billing: global ? `https://${d}` : 'https://www.codebuddy.cn',
    chat:    global ? `https://${d}` : 'https://copilot.tencent.com',
    domain:  d
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Per-account dispatcher (for proxyUrl support, or fallback to env proxy)
// ────────────────────────────────────────────────────────────────────────────
const dispatcherCache = new Map();
function getDispatcher(proxyUrl) {
  if (!proxyUrl) return undefined;
  if (!dispatcherCache.has(proxyUrl)) {
    dispatcherCache.set(proxyUrl, new ProxyAgent(proxyUrl));
  }
  return dispatcherCache.get(proxyUrl);
}

// ────────────────────────────────────────────────────────────────────────────
// HTTP request helper
// ────────────────────────────────────────────────────────────────────────────
async function request(url, { method = 'GET', headers = {}, body, account, timeoutMs = 30000, signal } = {}) {
  const lease = await acquireClashNode(account);
  let tempAgent;
  let dispatcher;
  if (lease) {
    tempAgent = new ProxyAgent(lease.proxyUrl);
    dispatcher = tempAgent;
  } else if (account?.credentials?.proxyUrl) {
    dispatcher = getDispatcher(account.credentials.proxyUrl);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const finalSignal = signal ? new AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const res = await undiciFetch(url, {
      method,
      headers,
      body,
      dispatcher,
      signal: finalSignal,
      redirect: 'error'
    });
    return res;
  } finally {
    clearTimeout(timer);
    lease?.release();
    if (tempAgent) tempAgent.close().catch(() => {});
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Headers
// ────────────────────────────────────────────────────────────────────────────
function authHeaders(account, extra = {}) {
  const ep = endpoints(account);
  const h = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${account.credentials.accessToken}`,
    'X-User-Id': account.principal || account.id || '',
    'X-Domain': ep.domain,
    'X-Product': 'SaaS',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': ep.global ? 'WorkBuddy/5.5.2' : 'CLI/2.63.2 CodeBuddy/2.63.2',
    ...extra
  };
  if (ep.global) {
    h['X-Conversation-ID'] = randomUUID();
    h['X-Conversation-Request-ID'] = randomUUID();
    h['X-Conversation-Message-ID'] = randomUUID();
  }
  return h;
}

// ────────────────────────────────────────────────────────────────────────────
// 1. TOKEN REFRESH — self-renewal
// ────────────────────────────────────────────────────────────────────────────
export async function refreshToken(account) {
  const ep = endpoints(account);
  if (!account.credentials?.refreshToken) {
    throw { code: 'NO_REFRESH_TOKEN', message: 'No refresh token configured for this account' };
  }
  const res = await request(`${ep.billing}/v2/plugin/auth/token/refresh`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${account.credentials.accessToken || ''}`,
      'X-Refresh-Token': account.credentials.refreshToken,
      'X-Auth-Refresh-Source': 'plugin',
      'X-Domain': ep.domain
    },
    body: '{}',
    account,
    timeoutMs: 20000
  });
  const data = await res.json().catch(() => ({ code: res.status, message: 'invalid JSON' }));
  if (res.status === 401 || res.status === 403 || [401, 403, 12153].includes(data.code)
      || /invalid_grant|refresh.?token.*(?:expired|invalid)|会话.*失效|登录.*过期/i.test(data.message || data.msg || '')) {
    throw { code: 'REFRESH_FAILED', message: data.message || data.msg || 'Refresh token invalid — re-login required', status: res.status };
  }
  if (!res.ok || ![0, 200].includes(data.code)) {
    throw { code: 'REFRESH_FAILED', message: data.message || data.msg || 'Refresh failed', status: res.status, upstreamCode: data.code };
  }
  const raw = data.data || {};
  const accessToken = raw.accessToken || raw.access_token;
  const refreshToken = raw.refreshToken || raw.refresh_token || account.credentials.refreshToken;
  if (!accessToken) throw { code: 'REFRESH_FAILED', message: 'Refresh response missing accessToken' };

  const updated = { ...account, credentials: { ...account.credentials, accessToken, refreshToken } };
  if (raw.domain) updated.domain = raw.domain;
  // exp conversions
  if (raw.expiresAtMs) updated.credentials.expiresAtMs = raw.expiresAtMs;
  else if (raw.expiresAt) {
    const n = Number(raw.expiresAt);
    updated.credentials.expiresAtMs = n < 1e11 ? n * 1000 : n;
  } else if (raw.expiresIn) {
    updated.credentials.expiresAtMs = Date.now() + raw.expiresIn * 1000;
  }
  return updated;
}

// ────────────────────────────────────────────────────────────────────────────
// 2. CHECK-IN STATUS (query whether already claimed today)
// ────────────────────────────────────────────────────────────────────────────
export async function checkinStatus(account) {
  const ep = endpoints(account);
  const paths = ep.global
    ? ['/billing/meter/checkin-activity-status', '/v2/billing/meter/checkin-activity-status']
    : ['/v2/billing/meter/checkin-activity-status'];
  let res, data;
  for (const p of paths) {
    res = await request(`${ep.billing}${p}`, {
      method: 'POST',
      headers: authHeaders(account),
      body: '{}',
      account,
      timeoutMs: 20000
    });
    data = await res.json().catch(() => ({ code: res.status, message: 'invalid JSON' }));
    if (res.ok && [0, 200].includes(data.code)) break;
    if (res.status === 401 || res.status === 403) break;
  }
  if (!res.ok || ![0, 200].includes(data.code)) {
    throw { code: 'CHECKIN_STATUS_FAILED', message: data.message || data.msg || 'Unknown', status: res.status, upstreamCode: data.code };
  }
  const r = data.data || {};
  return {
    known: true,
    active: r.active === true,
    supportsCheckin: r.active === true,
    todayCheckedIn: r.today_checked_in === true,
    streakDays: r.streak_days,
    dailyCredit: r.daily_credit,
    todayCredit: r.today_credit
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 3. CLAIM DAILY CHECK-IN
// ────────────────────────────────────────────────────────────────────────────
export async function claimDailyCheckin(account) {
  const ep = endpoints(account);
  // First read preflight status — already-claimed is idempotent, skip POST
  let status;
  try { status = await checkinStatus(account); } catch { status = null; }
  if (status && status.todayCheckedIn) return { already: true, credit: status.todayCredit };
  if (status && !status.active) return { notAvailable: true };

  const paths = ep.global
    ? ['/v2/billing/meter/daily-checkin', '/billing/meter/daily-checkin']
    : ['/v2/billing/meter/daily-checkin'];
  let res, data;
  for (const p of paths) {
    res = await request(`${ep.billing}${p}`, {
      method: 'POST',
      headers: authHeaders(account),
      body: '{}',
      account,
      timeoutMs: 20000
    });
    data = await res.json().catch(() => ({ code: res.status, message: 'invalid JSON' }));
    // 10001 = already checked in (server-side idempotent)
    if (data.code === 10001) return { already: true };
    if (res.ok && [0, 200].includes(data.code)) break;
    if (res.status === 401 || res.status === 403) break;
  }
  if (!res.ok || ![0, 200].includes(data.code)) {
    throw { code: 'CHECKIN_FAILED', message: data.message || data.msg || 'Unknown', status: res.status, upstreamCode: data.code };
  }
  return { success: true, credit: data.data?.credit ?? null };
}

// ────────────────────────────────────────────────────────────────────────────
// 4. USER CREDITS / BALANCE
// ────────────────────────────────────────────────────────────────────────────
export async function getUserCredits(account) {
  const ep = endpoints(account);
  const paths = ep.global
    ? ['/billing/meter/get-user-resource', '/v2/billing/meter/get-user-resource']
    : ['/v2/billing/meter/get-user-resource'];
  let res, data;
  for (const p of paths) {
    res = await request(`${ep.billing}${p}`, {
      method: 'POST',
      headers: authHeaders(account),
      body: JSON.stringify({
        PageNumber: 1, PageSize: 100,
        ProductCode: 'p_tcaca',
        Status: [0, 3],
        PackageEndTimeRangeBegin: new Date(Date.now() - new Date().getTimezoneOffset()*60000).toISOString().slice(0, 19).replace('T', ' '),
        PackageEndTimeRangeEnd: '2126-01-01 00:00:00'
      }),
      account,
      timeoutMs: 20000
    });
    data = await res.json().catch(() => ({ code: res.status, message: 'invalid JSON' }));
    if (res.ok && [0, 200].includes(data.code)) break;
    if (res.status === 401 || res.status === 403) break;
  }
  if (!res.ok || ![0, 200].includes(data.code)) {
    throw { code: 'BALANCE_FAILED', message: data.message || data.msg || 'Unknown', status: res.status, upstreamCode: data.code };
  }
  const rows = data.data?.Response?.Data?.Accounts || [];
  const packages = rows.map(a => ({
    name: a.PackageName || '',
    capacity: Number(a.CapacityRemain || 0),
    monthly: a.CapacityType === 4
  }));
  // Some international responses expose packages directly (Packages list)
  if (!packages.length && Array.isArray(data.data?.Packages)) {
    for (const pkg of data.data.Packages) {
      if (!pkg || typeof pkg !== 'object') continue;
      const value = Number(pkg.CycleRemainCapacityPrecise ?? pkg.CycleRemainCapacity ?? 0);
      packages.push({ name: pkg.PackageName || '', capacity: Number.isFinite(value) ? value : 0, monthly: false });
    }
  }
  const total = packages.reduce((s, p) => s + p.capacity, 0);
  return { total, packages };
}

// ────────────────────────────────────────────────────────────────────────────
// 5. MODEL CATALOG
// ────────────────────────────────────────────────────────────────────────────
export async function listModels(account) {
  const ep = endpoints(account);
  const baseHeaders = authHeaders(account);
  // /v3/config enforces a three-part CLI UA; the enterprise catalog endpoint takes the normal headers.
  const cliHeaders = {
    ...baseHeaders,
    'User-Agent': ep.global ? 'WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/2.137.1' : 'WorkBuddy/2.63.2 WorkBuddy/2.63.2 CLI/2.63.2'
  };
  const probes = ep.global
    ? [
        { path: '/v3/config', headers: cliHeaders },
        { path: '/console/enterprises/personal/models', headers: baseHeaders },
        { path: '/v2/enterprises/personal/models', headers: baseHeaders }
      ]
    : [
        { path: '/console/enterprises/personal/models', headers: baseHeaders },
        { path: '/v2/enterprises/personal/models', headers: baseHeaders },
        { path: '/v3/config', headers: cliHeaders }
      ];

  const parsePayload = (data) => {
    // Narrow shape: plain array of model names
    if (Array.isArray(data)) {
      return data.map(id => ({ id: String(id).trim() })).filter(m => m.id);
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.models)) return [];
    // CN enterprise endpoint restricts to the `cli` agent's whitelist
    let cliIds = null;
    if (!ep.global && Array.isArray(data.agents)) {
      const cli = data.agents.find(a => a && a.name === 'cli');
      if (cli && Array.isArray(cli.models)) cliIds = new Set(cli.models.map(String));
    }
    return data.models
      .filter(m => m && m.id && !m.disabled)
      .filter(m => !cliIds || cliIds.has(String(m.id)))
      .map(m => ({
        id: String(m.id),
        name: m.name || String(m.id),
        family: m.vendor || '',
        contextWindow: Number(m.maxInputTokens || 0),
        maxOutputTokens: Number(m.maxOutputTokens || 0),
        supportsToolCall: m.supportsToolCall === true,
        supportsImages: m.supportsImages === true,
        description: m.descriptionZh || m.descriptionEn || ''
      }));
  };

  const merged = new Map();
  for (const probe of probes) {
    try {
      const res = await request(`${ep.chat}${probe.path}`, {
        method: 'GET',
        headers: probe.headers,
        account,
        timeoutMs: 20000
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || ![0, 200].includes(data.code)) continue;
      const list = parsePayload(data.data);
      for (const m of list) {
        if (!merged.has(m.id)) merged.set(m.id, m);
        else if (!merged.get(m.id).name && m.name) merged.get(m.id).name = m.name;
      }
    } catch {
      // try next endpoint
    }
  }
  return [...merged.values()];
}

// ────────────────────────────────────────────────────────────────────────────
// 6. CHAT COMPLETIONS (streaming passthrough)
// ────────────────────────────────────────────────────────────────────────────
function contentIsEmpty(content) {
  if (content == null) return true;
  if (typeof content === 'string') return content.trim() === '';
  if (Array.isArray(content)) {
    if (!content.length) return true;
    return content.every(p => {
      if (typeof p === 'string') return p.trim() === '';
      if (!p || typeof p !== 'object') return true;
      if (p.type === 'text' || typeof p.text === 'string') return !String(p.text || '').trim();
      return false; // image_url / file 等非文本内容视为非空
    });
  }
  return false;
}

// Upstream rejects the whole request with 11151 "a message has empty content" if any
// message has empty content. Drop empty user/system/assistant messages, and replace
// empty tool-related content with a non-empty placeholder to keep the call pairing intact.
export function sanitizeMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  const cleaned = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'developer') msg.role = 'system';
    const hasTools = (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) || !!msg.function_call;
    if (contentIsEmpty(msg.content)) {
      if (msg.role === 'assistant' && hasTools) {
        msg.content = '(tool call)';
      } else if (msg.role === 'tool' || msg.role === 'function') {
        msg.content = '(empty result)';
      } else {
        continue;
      }
    }
    cleaned.push(msg);
  }
  return cleaned;
}

// Prepares the request body (mirrors prepareChatBody from workbuddy-core.mjs)
export function prepareChatBody(body) {
  const obj = typeof body === 'string' ? JSON.parse(body) : body;
  if (!obj || typeof obj !== 'object') return body;
  obj.stream = true;
  if (Array.isArray(obj.messages)) {
    obj.messages = sanitizeMessages(obj.messages);
    // upstream requires the first message to be a system prompt (error 11128);
    // use non-empty content so it doesn't trip the empty-message check (11151)
    const first = obj.messages[0];
    if (first && first.role !== 'system') {
      obj.messages.unshift({ role: 'system', content: 'You are a helpful assistant.' });
    }
  }
  // drop max_completion_tokens if max_tokens set
  if (obj.max_completion_tokens !== undefined && obj.max_tokens === undefined) {
    obj.max_tokens = obj.max_completion_tokens;
  }
  delete obj.max_completion_tokens;
  // reasoning models burn max_tokens on reasoning_content first — a tiny cap leaves
  // zero budget for the actual answer and the client sees an empty reply
  if (REASONING_MODEL_PATTERN.test(String(obj.model || '')) && typeof obj.max_tokens === 'number' && obj.max_tokens < REASONING_MIN_TOKENS) {
    obj.max_tokens = REASONING_MIN_TOKENS;
  }
  // normalize tool_choice
  const choice = obj.tool_choice;
  if (typeof choice === 'string' && choice.trim().toLowerCase() === 'none') {
    delete obj.tools; delete obj.functions;
  }
  return JSON.stringify(obj);
}

export async function chatCompletions(account, rawBody, { signal, timeoutMs = 300000 } = {}) {
  const ep = endpoints(account);
  const bodyStr = typeof rawBody === 'string' ? rawBody : prepareChatBody(rawBody);
  const lease = await acquireClashNode(account);
  let tempAgent;
  let dispatcher;
  if (lease) {
    tempAgent = new ProxyAgent(lease.proxyUrl);
    dispatcher = tempAgent;
  } else if (account.credentials?.proxyUrl) {
    dispatcher = getDispatcher(account.credentials.proxyUrl);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const finalSignal = signal ? new AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const res = await undiciFetch(`${ep.chat}/v2/chat/completions`, {
      method: 'POST',
      headers: authHeaders(account),
      body: bodyStr,
      dispatcher,
      signal: finalSignal,
      redirect: 'error'
    });
    return res; // caller handles streaming
  } finally {
    clearTimeout(timer);
    lease?.release();
    if (tempAgent) tempAgent.close().catch(() => {});
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 7. DEVICE AUTHORIZATION LOGIN (OAuth) — official login flow, no password API
// ────────────────────────────────────────────────────────────────────────────
function anonHeaders(ep) {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': ep.global ? 'WorkBuddy/5.5.2' : 'CLI/2.63.2 CodeBuddy/2.63.2',
    'X-Domain': ep.domain,
    'X-Product': ep.global ? 'WorkBuddy AI' : 'SaaS',
    'X-No-Authorization': 'true',
    'X-No-User-Id': 'true'
  };
}

export function decodeJwtSub(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return '';
    const payload = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return payload.sub ? String(payload.sub) : '';
  } catch {
    return '';
  }
}

export async function startDeviceLogin({ edition = 'ai', domain, proxyUrl, clashNode } = {}) {
  const acct = {
    edition,
    domain: domain || (edition === 'ai' ? 'www.workbuddy.ai' : 'www.workbuddy.cn'),
    credentials: { proxyUrl: proxyUrl || null, clashNode: clashNode || null }
  };
  const ep = endpoints(acct);
  const platform = edition === 'ai' ? 'workbuddy-ai' : 'CLI';
  const res = await request(`${ep.billing}/v2/plugin/auth/state?platform=${platform}`, {
    method: 'POST',
    headers: anonHeaders(ep),
    body: '{}',
    account: acct,
    timeoutMs: 20000
  });
  const data = await res.json().catch(() => ({ code: res.status, message: 'invalid JSON' }));
  const r = data.data || {};
  if (!res.ok || ![0, 200].includes(data.code) || !r.state || !r.authUrl) {
    throw { code: 'LOGIN_START_FAILED', message: data.message || data.msg || `登录服务返回异常 (HTTP ${res.status})`, status: res.status, upstreamCode: data.code };
  }
  return { state: r.state, authUrl: r.authUrl, edition, domain: ep.domain };
}

export async function pollDeviceLogin({ state, edition = 'ai', domain, proxyUrl, clashNode } = {}) {
  const acct = {
    edition,
    domain: domain || (edition === 'ai' ? 'www.workbuddy.ai' : 'www.workbuddy.cn'),
    credentials: { proxyUrl: proxyUrl || null, clashNode: clashNode || null }
  };
  const ep = endpoints(acct);
  const res = await request(`${ep.billing}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, {
    method: 'GET',
    headers: anonHeaders(ep),
    account: acct,
    timeoutMs: 20000
  });
  const data = await res.json().catch(() => ({ code: res.status, message: 'invalid JSON' }));
  const r = data.data || {};
  const accessToken = r.accessToken || r.access_token;
  if (accessToken) {
    const refreshToken = r.refreshToken || r.refresh_token || '';
    let expiresAtMs = null;
    if (r.expiresAtMs) expiresAtMs = Number(r.expiresAtMs);
    else if (r.expiresAt) {
      const n = Number(r.expiresAt);
      expiresAtMs = n < 1e11 ? n * 1000 : n;
    } else if (r.expiresIn) expiresAtMs = Date.now() + Number(r.expiresIn) * 1000;

    let uid = decodeJwtSub(accessToken);
    let nickname = '';
    try {
      const acctHeaders = {
        ...anonHeaders(ep),
        Authorization: `Bearer ${accessToken}`,
        'X-User-Id': uid || ''
      };
      delete acctHeaders['X-No-Authorization'];
      const ares = await request(`${ep.billing}/v2/plugin/login/account?state=${encodeURIComponent(state)}`, {
        method: 'GET',
        headers: acctHeaders,
        account: acct,
        timeoutMs: 15000
      });
      const ad = await ares.json().catch(() => ({}));
      const info = ad.data || {};
      if (info.uid) uid = String(info.uid);
      nickname = info.nickname || info.name || info.email || info.userName || '';
    } catch {}
    return { status: 'ready', accessToken, refreshToken, expiresAtMs, uid, nickname, domain: r.domain || ep.domain };
  }
  if (data.code === 11217 || data.code === 0 || data.code === 200) return { status: 'waiting' };
  const msg = String(data.message || data.msg || '');
  if (/expire|invalid.?state|超时|过期/i.test(msg)) return { status: 'expired', message: msg };
  throw { code: 'LOGIN_POLL_FAILED', message: msg || `授权查询失败 (HTTP ${res.status})`, status: res.status, upstreamCode: data.code };
}

// ────────────────────────────────────────────────────────────────────────────
// Error classification (from workbuddy-core.mjs classifyUpstreamError)
// ────────────────────────────────────────────────────────────────────────────
const HARD_CREDIT_MARKERS = [
  'insufficient credit', 'no credit', 'credit exhausted', 'out of credit',
  'quota exceeded', 'quota exhaust', 'payment required', 'credit not enough',
  'not enough credit', '积分不足', '额度不足', '余额不足', '积分用完', '额度用尽', '没有积分'
];
const SESSION_DEAD_MARKERS = ['Offline user session not found', '12153'];
const POLICY_REJECT_MARKERS = ['request illegal', '"code":11140', 'unapproved channel', '"code":11128'];

const REASONING_MODEL_PATTERN = /kimi-k3|deepseek-r1|thinking|reason/i;
const REASONING_MIN_TOKENS = 512;

export function classifyError(status, body = '') {
  if (status === 402) return 'hard_credit';
  const lower = String(body).toLowerCase();
  for (const marker of HARD_CREDIT_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || String(body).includes(marker)) return 'hard_credit';
  }
  for (const marker of SESSION_DEAD_MARKERS) {
    if (String(body).includes(marker)) return 'session_dead';
  }
  for (const marker of POLICY_REJECT_MARKERS) {
    if (String(body).includes(marker)) return 'policy_reject';
  }
  if (status === 429) return 'soft_rate';
  if (status === 404) return 'not_found';
  if (status >= 500) return 'server';
  if (status >= 400) return 'client';
  return 'client';
}
