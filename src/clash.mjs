// Clash controller integration: per-account exit node switching.
// Talks to Clash/mihomo external controller (e.g. http://127.0.0.1:9097) and
// can also read a subscription URL to list nodes when the controller is unreachable.

import { logger } from './logger.mjs';

const GROUP_TYPES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay']);
const CACHE_TTL_MS = 30000;

const DEFAULTS = {
  enabled: false,
  subscriptionUrl: '',
  controllerUrl: '',
  controllerSecret: '',
  groupName: '',
  proxyUrl: ''
};

let current = { ...DEFAULTS };
let lockChain = Promise.resolve();
let cached = null; // { sig, at, base, port, group, current, proxies }

function isGroupType(t) {
  return GROUP_TYPES.has(t);
}

function settingsSig(s) {
  return [s.controllerUrl || '', s.controllerSecret || '', s.groupName || ''].join('|');
}

export function configureClash(settings = {}) {
  const s = settings || {};
  current = {
    enabled: s.enabled === true,
    subscriptionUrl: String(s.subscriptionUrl || '').trim(),
    controllerUrl: String(s.controllerUrl || '').trim(),
    controllerSecret: String(s.controllerSecret || '').trim(),
    groupName: String(s.groupName || '').trim(),
    proxyUrl: String(s.proxyUrl || '').trim()
  };
  cached = null;
}

export function getClashSettings() {
  return { ...current };
}

async function controllerRequest(base, path, { method = 'GET', body, timeoutMs = 4000 } = {}) {
  const headers = {};
  if (current.controllerSecret) headers.Authorization = `Bearer ${current.controllerSecret}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error'
  });
}

function pickGroup(proxies, preferred) {
  if (preferred && proxies[preferred] && isGroupType(proxies[preferred].type)) return preferred;
  const selectors = Object.entries(proxies || {})
    .filter(([name, p]) => p && p.type === 'Selector' && name !== 'GLOBAL');
  if (!selectors.length) return null;
  const score = ([, p]) => (p.all || []).filter(n => proxies[n] && !isGroupType(proxies[n].type)).length;
  selectors.sort((a, b) => score(b) - score(a));
  return selectors[0][0];
}

async function resolveController(force = false) {
  const sig = settingsSig(current);
  if (!force && cached && cached.sig === sig && Date.now() - cached.at < CACHE_TTL_MS) return cached;
  const bases = current.controllerUrl
    ? [current.controllerUrl.replace(/\/+$/, '')]
    : ['http://127.0.0.1:9097', 'http://127.0.0.1:9090'];
  const errors = [];
  for (const base of bases) {
    try {
      const cfgRes = await controllerRequest(base, '/configs');
      if (!cfgRes.ok) { errors.push(`${base} /configs 返回 HTTP ${cfgRes.status}`); continue; }
      const configs = await cfgRes.json().catch(() => ({}));
      const proxiesRes = await controllerRequest(base, '/proxies');
      if (!proxiesRes.ok) { errors.push(`${base} /proxies 返回 HTTP ${proxiesRes.status}`); continue; }
      const pdata = await proxiesRes.json().catch(() => ({}));
      const proxies = pdata.proxies || {};
      const group = pickGroup(proxies, current.groupName);
      if (!group) { errors.push(`${base} 未找到可用的 Selector 代理分组`); continue; }
      const port = Number(configs['mixed-port'] || configs.port || configs['socks-port'] || 0);
      if (!port) { errors.push(`${base} 未读取到本地代理端口（mixed-port/port）`); continue; }
      cached = {
        sig,
        at: Date.now(),
        base,
        port,
        group,
        current: proxies[group]?.now || null,
        proxies
      };
      return cached;
    } catch (e) {
      errors.push(`${base} 连接失败（${e.message || e.code || e}）`);
    }
  }
  const err = new Error(`无法连接 Clash 控制接口：${errors.join('；')}`);
  err.code = 'CLASH_UNREACHABLE';
  throw err;
}

function listGroupNodes(proxies, group) {
  const all = proxies?.[group]?.all || [];
  return all
    .filter(n => proxies[n] && !isGroupType(proxies[n].type))
    .map(n => ({ name: n, type: proxies[n].type || '' }));
}

function listSelectorGroups(proxies) {
  return Object.entries(proxies || {})
    .filter(([name, p]) => p && p.type === 'Selector' && name !== 'GLOBAL')
    .map(([name]) => name);
}

// ── Subscription YAML (lightweight parser for node names) ──
function parseYamlScalar(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith('"')) {
    let out = '';
    let i = 1;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\\') {
        const next = s[i + 1];
        if (next === 'U') {
          const hex = s.slice(i + 2, i + 10);
          if (/^[0-9a-fA-F]{8}$/.test(hex)) { out += String.fromCodePoint(parseInt(hex, 16)); i += 10; continue; }
        }
        if (next === 'u') {
          const hex = s.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 6; continue; }
        }
        if (next === 'x') {
          const hex = s.slice(i + 2, i + 4);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4; continue; }
        }
        if (next === 'n') { out += '\n'; i += 2; continue; }
        if (next === 't') { out += '\t'; i += 2; continue; }
        out += next ?? '';
        i += 2;
        continue;
      }
      if (ch === '"') break;
      out += ch;
      i++;
    }
    return out;
  }
  if (s.startsWith("'")) {
    const end = s.lastIndexOf("'");
    return s.slice(1, end > 0 ? end : undefined).replace(/''/g, "'");
  }
  const hash = s.search(/\s#/);
  if (hash >= 0) s = s.slice(0, hash);
  return s.trim();
}

function parseSubscriptionYaml(text) {
  const lines = String(text || '').split(/\r?\n/);
  const nodes = [];
  let inProxies = false;
  let cur = null;
  for (const line of lines) {
    if (!inProxies) {
      if (/^proxies:\s*(#.*)?$/.test(line)) inProxies = true;
      continue;
    }
    if (/^[^\s#-]/.test(line)) break; // next top-level key
    const itemMatch = line.match(/^\s*-\s+(.*)$/);
    if (itemMatch) {
      const rest = itemMatch[1];
      if (rest.startsWith('{')) {
        const nameM = rest.match(/name:\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,}]+)/);
        const typeM = rest.match(/type:\s*([^,}]+)/);
        if (nameM) nodes.push({ name: parseYamlScalar(nameM[1]), type: typeM ? parseYamlScalar(typeM[1]) : '' });
        cur = null;
        continue;
      }
      const nm = rest.match(/^name:\s*(.*)$/);
      if (nm) {
        cur = { name: parseYamlScalar(nm[1]), type: '' };
        nodes.push(cur);
        continue;
      }
      const tm = rest.match(/^type:\s*(.*)$/);
      if (tm && cur && !cur.type) cur.type = parseYamlScalar(tm[1]);
      continue;
    }
    const sub = line.match(/^\s+(name|type):\s*(.*)$/);
    if (sub && cur && sub[1] === 'type' && !cur.type) cur.type = parseYamlScalar(sub[2]);
  }
  return nodes.filter(n => n.name);
}

async function fetchSubscriptionNodes(url) {
  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': 'clash.meta', Accept: '*/*' },
      signal: AbortSignal.timeout(12000),
      redirect: 'follow'
    });
  } catch (e) {
    throw new Error(`订阅地址请求失败（${e.message || e.code || e}）`);
  }
  if (!res.ok) throw new Error(`订阅地址返回 HTTP ${res.status}`);
  const text = await res.text();
  const nodes = parseSubscriptionYaml(text);
  if (!nodes.length) throw new Error('订阅内容里没有解析到节点（请确认是 Clash 格式订阅）');
  return nodes;
}

export async function getClashStatus() {
  const settings = { ...current };
  const out = {
    settings,
    controller: { ok: false, url: '', port: null, group: '', current: '', groups: [], error: '' },
    subscription: { ok: false, count: 0, error: '' },
    nodes: [],
    source: 'none'
  };
  try {
    const ctrl = await resolveController(true);
    out.controller = {
      ok: true,
      url: ctrl.base,
      port: ctrl.port,
      group: ctrl.group,
      current: ctrl.current || '',
      groups: listSelectorGroups(ctrl.proxies),
      error: ''
    };
    out.nodes = listGroupNodes(ctrl.proxies, ctrl.group);
    out.source = 'controller';
  } catch (e) {
    out.controller.error = e.message || String(e);
  }
  if (settings.subscriptionUrl) {
    try {
      const subNodes = await fetchSubscriptionNodes(settings.subscriptionUrl);
      out.subscription = { ok: true, count: subNodes.length, error: '' };
      if (!out.nodes.length) {
        out.nodes = subNodes;
        out.source = 'subscription';
      }
    } catch (e) {
      out.subscription = { ok: false, count: 0, error: e.message || String(e) };
    }
  }
  return out;
}

// Acquire the global switch lock, switch the Clash selector to the account's
// bound node, and keep the lock until the caller releases it (after upstream
// response headers arrive, so concurrent requests don't cross nodes).
export async function acquireClashNode(account) {
  const node = account?.credentials?.clashNode;
  if (!node || !current.enabled) return null;
  let releaseLock;
  const prev = lockChain;
  lockChain = new Promise(r => { releaseLock = r; });
  await prev;
  let released = false;
  const release = () => {
    if (!released) { released = true; releaseLock(); }
  };
  try {
    let info;
    try {
      info = await resolveController();
    } catch {
      info = await resolveController(true);
    }
    if (info.current !== node) {
      const res = await controllerRequest(info.base, `/proxies/${encodeURIComponent(info.group)}`, {
        method: 'PUT',
        body: { name: node },
        timeoutMs: 8000
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        throw new Error(`Clash 返回 HTTP ${res.status}${t ? `：${t.slice(0, 120)}` : ''}`);
      }
      info.current = node;
      info.at = Date.now();
      logger.info(`[clash] switched group「${info.group}」→ ${node}`);
    }
    const proxyUrl = current.proxyUrl || `http://127.0.0.1:${info.port}`;
    return { proxyUrl, node, group: info.group, release };
  } catch (e) {
    release();
    const err = new Error(`切换 Clash 节点「${node}」失败：${e.message || e.code || e}`);
    err.code = 'CLASH_SWITCH_FAILED';
    throw err;
  }
}
