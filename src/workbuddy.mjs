// WorkBuddy International (workbuddy.ai) & CN (workbuddy.cn / codebuddy.cn)
// API client — extracted from dsh-credit-hub provider-buddy.mjs
// Depends ONLY on Node built-ins (fetch, node:crypto, node:timers/promises).

// ProxyAgent from undici — for per-account proxyUrl support (static import, undici is tiny and commonly bundled)
import { ProxyAgent } from 'undici';
import { randomUUID } from 'node:crypto';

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
  const dispatcher = account?.credentials?.proxyUrl
    ? getDispatcher(account.credentials.proxyUrl)
    : undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const finalSignal = signal ? new AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const res = await fetch(url, {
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
  const res = await request(`${ep.billing}/v2/billing/meter/checkin-activity-status`, {
    method: 'POST',
    headers: authHeaders(account),
    body: '{}',
    account,
    timeoutMs: 20000
  });
  const data = await res.json().catch(() => ({ code: res.status, message: 'invalid JSON' }));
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

  const res = await request(`${ep.billing}/v2/billing/meter/daily-checkin`, {
    method: 'POST',
    headers: authHeaders(account),
    body: '{}',
    account,
    timeoutMs: 20000
  });
  const data = await res.json().catch(() => ({ code: res.status, message: 'invalid JSON' }));
  // 10001 = already checked in (server-side idempotent)
  if (data.code === 10001) return { already: true };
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
  const res = await request(`${ep.billing}/v2/billing/meter/get-user-resource`, {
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
  const data = await res.json().catch(() => ({ code: res.status, message: 'invalid JSON' }));
  if (!res.ok || ![0, 200].includes(data.code)) {
    throw { code: 'BALANCE_FAILED', message: data.message || data.msg || 'Unknown', status: res.status, upstreamCode: data.code };
  }
  const rows = data.data?.Response?.Data?.Accounts || [];
  const packages = rows.map(a => ({
    name: a.PackageName || '',
    capacity: Number(a.CapacityRemain || 0),
    monthly: a.CapacityType === 4
  }));
  const total = packages.reduce((s, p) => s + p.capacity, 0);
  return { total, packages };
}

// ────────────────────────────────────────────────────────────────────────────
// 5. MODEL CATALOG
// ────────────────────────────────────────────────────────────────────────────
export async function listModels(account) {
  const ep = endpoints(account);
  // International uses /v3/config, domestic uses /v2/enterprises/personal/models
  const path = ep.global ? '/v3/config' : '/v2/enterprises/personal/models';
  const res = await request(`${ep.chat}${path}`, {
    method: 'POST',
    headers: authHeaders(account),
    body: '{}',
    account,
    timeoutMs: 20000
  });
  const data = await res.json().catch(() => ({ code: res.status, message: 'invalid JSON' }));
  if (!res.ok || ![0, 200].includes(data.code)) return [];
  const raw = data.data || {};
  const list = ep.global
    ? (raw.models || [])
    : (raw.Models || raw.models || []);
  return list.map(m => ({
    id: m.model || m.name || m.id,
    name: m.displayName || m.name || m.model,
    family: m.family || '',
    contextWindow: Number(m.contextWindow || m.context_window || 0),
    supportsToolCall: m.supportsToolCall === true || m.supports_tool_call === true,
    supportsImages: m.supportsImages === true || m.supports_images === true
  })).filter(m => m.id);
}

// ────────────────────────────────────────────────────────────────────────────
// 6. CHAT COMPLETIONS (streaming passthrough)
// ────────────────────────────────────────────────────────────────────────────
// Prepares the request body (mirrors prepareChatBody from workbuddy-core.mjs)
export function prepareChatBody(body) {
  const obj = typeof body === 'string' ? JSON.parse(body) : body;
  if (!obj || typeof obj !== 'object') return body;
  obj.stream = true;
  if (Array.isArray(obj.messages)) {
    for (const msg of obj.messages) {
      if (msg && msg.role === 'developer') msg.role = 'system';
    }
    // ensureSystemHead: prepend a system if the list starts with non-system
    const first = obj.messages[0];
    if (first && first.role !== 'system') {
      obj.messages.unshift({ role: 'system', content: '' });
    }
  }
  // drop max_completion_tokens if max_tokens set
  if (obj.max_completion_tokens !== undefined && obj.max_tokens === undefined) {
    obj.max_tokens = obj.max_completion_tokens;
  }
  delete obj.max_completion_tokens;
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const finalSignal = signal ? new AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const dispatcher = account.credentials?.proxyUrl
      ? getDispatcher(account.credentials.proxyUrl)
      : undefined;
    const res = await fetch(`${ep.chat}/v2/chat/completions`, {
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
  }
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
const POLICY_REJECT_MARKERS = ['request illegal', '"code":11140'];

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
