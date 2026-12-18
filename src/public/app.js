'use strict';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad2 = n => String(n).padStart(2, '0');

const state = {
  key: localStorage.getItem('wkbd_admin_key') || '',
  data: null,
  settingsFilled: false,
  login: null,
  clash: { settingsFilled: false, status: null, nodes: [] },
  share: { mode: 'export' }
};

function fmtTime(ts) {
  if (!ts) return '--';
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch { return '--'; }
}

function errMessage(data, fallback) {
  if (!data) return fallback;
  if (typeof data.error === 'string') return data.error;
  if (data.error && typeof data.error === 'object') return data.error.message || fallback;
  return data.message || fallback;
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (state.key) headers.Authorization = `Bearer ${state.key}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch {
    throw new Error('无法连接本机服务，请确认程序仍在运行');
  }
  let data = {};
  try { data = await res.json(); } catch {}
  if (res.status === 401) {
    const err = new Error('管理密钥不正确或已失效');
    err.unauthorized = true;
    throw err;
  }
  if (!res.ok || data.ok === false) {
    throw new Error(errMessage(data, `请求失败（HTTP ${res.status}）`));
  }
  return data;
}

// ────── Toast ──────
let toastTimer = null;
function toast(msg, type = '', ms = 3200) {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast ${type}`;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

// ────── Lock screen ──────
function showLock(errorMsg) {
  $('app').classList.add('hidden');
  $('lockScreen').classList.remove('hidden');
  if (errorMsg) {
    $('lockError').textContent = errorMsg;
    $('lockError').classList.remove('hidden');
  } else {
    $('lockError').classList.add('hidden');
  }
}

function showApp() {
  $('lockScreen').classList.add('hidden');
  $('app').classList.remove('hidden');
}

async function unlock() {
  const key = $('lockKey').value.trim();
  if (!key) {
    $('lockError').textContent = '请输入管理密钥';
    $('lockError').classList.remove('hidden');
    return;
  }
  const btn = $('lockBtn');
  btn.disabled = true;
  btn.textContent = '正在验证…';
  const prevKey = state.key;
  state.key = key;
  try {
    await loadOverview();
    localStorage.setItem('wkbd_admin_key', key);
    $('lockKey').value = '';
    showApp();
    loadModels();
    loadClash();
  } catch (e) {
    state.key = prevKey;
    $('lockError').textContent = e.unauthorized ? '密钥不正确，请检查配置文件中的 server.apiKey' : (e.message || '连接失败');
    $('lockError').classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = '解锁管理台';
  }
}

function handleAuthLost() {
  stopLoginPolling();
  state.key = '';
  localStorage.removeItem('wkbd_admin_key');
  showLock('管理密钥已变更或失效，请重新输入');
}

function handleErr(e) {
  if (e && e.unauthorized) { handleAuthLost(); return; }
  toast((e && e.message) || '操作失败', 'err', 5000);
}

// ────── Overview ──────
async function loadOverview() {
  const data = await api('/api/admin/overview');
  state.data = data;
  render();
  if (!state.settingsFilled) {
    fillSettings();
    state.settingsFilled = true;
  }
}

function render() {
  const d = state.data;
  if (!d) return;

  const schedPill = $('schedPill');
  const on = d.scheduler.enabled && d.schedulerRunning;
  schedPill.textContent = on ? '自动签到：已开启' : '自动签到：已关闭';
  schedPill.className = `pill ${on ? 'ok' : 'warn'}`;

  $('infoBase').textContent = d.openaiBase || '--';
  $('infoKey').textContent = d.server.apiKey || '（未设置）';
  $('infoConfigPath').textContent = d.configPath || '--';
  $('infoDataDir').textContent = d.dataDir || '--';

  const accounts = d.accounts || [];
  $('accountCount').textContent = String(accounts.length);
  $('emptyAccounts').classList.toggle('hidden', accounts.length > 0);
  $('accountList').innerHTML = accounts.map(renderAccount).join('');
}

function renderAccount(a) {
  const rt = a.runtime || {};
  const editionLabel = a.edition === 'ai' ? '国际版' : '国内版';
  const editionClass = a.edition === 'ai' ? 'intl' : 'cn';

  const chips = [];
  if (a.hasRefreshToken) chips.push('<span class="chip ok">登录凭据正常</span>');
  else chips.push('<span class="chip err">缺少登录凭据</span>');

  if (a.hasAccessToken && a.tokenExpiresAtMs) {
    const expired = a.tokenExpiresAtMs < Date.now();
    chips.push(`<span class="chip ${expired ? 'warn' : ''}">Token ${expired ? '已过期（将自动刷新）' : '有效期至 ' + esc(fmtTime(a.tokenExpiresAtMs))}</span>`);
  }

  if (rt.todayCheckedIn === true) chips.push('<span class="chip ok">今日已签到</span>');
  else if (rt.todayCheckedIn === false) chips.push('<span class="chip warn">今日未签到</span>');
  else chips.push('<span class="chip">今日状态未知</span>');

  if (rt.streakDays != null) chips.push(`<span class="chip">连续 ${esc(rt.streakDays)} 天</span>`);
  if (rt.creditsTotal != null) chips.push(`<span class="chip">剩余积分 ${esc(rt.creditsTotal)}</span>`);
  if (a.clashNode) chips.push(`<span class="chip">Clash 节点：${esc(a.clashNode)}</span>`);

  let scheduleText;
  if (a.enabled === false) scheduleText = '账号已停用（不参与自动签到）';
  else if (a.checkin && a.checkin.enabled === false) scheduleText = '已启用，但未勾选参与自动签到';
  else scheduleText = `自动签到：每天 ${pad2(a.checkin?.hour ?? 0)}:${pad2(a.checkin?.minute ?? 0)}（随机浮动 ±${a.checkin?.jitterMinutes ?? 0} 分钟）`;

  const tokenLine = `refreshToken：${a.refreshTokenPreview || '未设置'}${a.proxyUrl ? ` · 代理：${a.proxyUrl}` : ''}${a.clashNode ? ` · Clash 节点：${a.clashNode}` : ''}`;

  let lastLine;
  if (rt.lastCheckinAt) {
    lastLine = `<div class="${rt.lastCheckinOk ? 'last-ok' : 'last-err'}">上次操作：${esc(fmtTime(rt.lastCheckinAt))} · ${esc(rt.lastMessage || '')}</div>`;
  } else {
    lastLine = '<div>尚未执行过签到，可点击下方「立即签到」</div>';
  }

  const idAttr = esc(a.id);
  return `
    <div class="account-card ${a.enabled === false ? 'disabled' : ''}">
      <div class="account-top">
        <div>
          <div class="account-name">
            <span>${esc(a.label)}</span>
            <span class="badge ${editionClass}">${editionLabel}</span>
            ${a.enabled === false ? '<span class="badge off">已停用</span>' : ''}
          </div>
          <div class="account-id">账号 ID：${idAttr}${a.principal ? ` · 用户 ID：${esc(a.principal)}` : ''}</div>
        </div>
      </div>
      <div class="chips">${chips.join('')}</div>
      <div class="account-meta">
        <div>${esc(scheduleText)}</div>
        <div>${esc(tokenLine)}</div>
        ${lastLine}
      </div>
      <div class="account-actions">
        <button class="btn primary-soft small" data-action="checkin" data-id="${idAttr}">立即签到</button>
        <button class="btn small" data-action="status" data-id="${idAttr}">查询今日状态 / 积分</button>
        <button class="btn small" data-action="refresh" data-id="${idAttr}">刷新 Token</button>
        <button class="btn ghost small" data-action="edit" data-id="${idAttr}">编辑</button>
        <button class="btn danger small" data-action="delete" data-id="${idAttr}">删除</button>
      </div>
    </div>`;
}

function fillSettings() {
  const d = state.data;
  if (!d) return;
  const s = d.scheduler || {};
  $('schedEnabled').checked = s.enabled !== false;
  $('schedHour').value = s.defaultHour ?? 10;
  $('schedMinute').value = s.defaultMinute ?? 0;
  $('schedJitter').value = s.jitterMinutes ?? 30;
  $('schedRetry').value = s.retryMinutes ?? 30;
  $('schedStartup').checked = s.startupCheckin !== false;
  const tzSel = $('schedTimezone');
  const tz = s.timezone || 'Asia/Shanghai';
  if (![...tzSel.options].some(o => o.value === tz)) {
    const opt = document.createElement('option');
    opt.value = tz;
    opt.textContent = tz;
    tzSel.appendChild(opt);
  }
  tzSel.value = tz;

  const srv = d.server || {};
  const hostSel = $('srvHost');
  if (![...hostSel.options].some(o => o.value === srv.host)) {
    const opt = document.createElement('option');
    opt.value = srv.host;
    opt.textContent = srv.host;
    hostSel.appendChild(opt);
  }
  hostSel.value = srv.host || '127.0.0.1';
  $('srvPort').value = srv.port ?? 7890;
  $('srvApiKey').value = srv.apiKey || '';
  $('srvDataDir').value = d.dataDir || '';
}

// ────── Device authorization login ──────
function stopLoginPolling() {
  if (state.login && state.login.timer) clearInterval(state.login.timer);
  state.login = null;
}

async function startLogin() {
  if (state.login) return;
  const btn = $('loginBtn');
  const edition = $('loginEdition').value;
  const body = {
    edition,
    proxyUrl: $('loginProxy').value.trim(),
    clashNode: $('loginClashNode').value || '',
    label: $('loginLabel').value.trim()
  };
  btn.disabled = true;
  btn.textContent = '正在创建授权…';
  $('loginResult').classList.add('hidden');
  try {
    const r = await api('/api/admin/login/start', { method: 'POST', body });
    state.login = { id: r.loginId, authUrl: r.authUrl, timer: null };
    $('loginLink').href = r.authUrl;
    $('loginPanel').classList.remove('hidden');
    try { window.open(r.authUrl, '_blank', 'noopener,noreferrer'); } catch {}
    state.login.timer = setInterval(pollLogin, 1500);
  } catch (e) {
    if (e.unauthorized) { handleAuthLost(); return; }
    const box = $('loginResult');
    box.className = 'login-result err';
    box.textContent = `创建授权失败：${e.message}`;
    box.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = '开始授权登录';
  }
}

async function pollLogin() {
  if (!state.login) return;
  const loginId = state.login.id;
  let r;
  try {
    r = await api(`/api/admin/login/poll?id=${encodeURIComponent(loginId)}`);
  } catch (e) {
    if (!state.login || state.login.id !== loginId) return;
    stopLoginPolling();
    $('loginPanel').classList.add('hidden');
    if (e.unauthorized) { handleAuthLost(); return; }
    const box = $('loginResult');
    box.className = 'login-result err';
    box.textContent = e.message || '授权失败，请重试';
    box.classList.remove('hidden');
    return;
  }
  if (!state.login || state.login.id !== loginId) return;
  if (r.status === 'waiting') return;

  stopLoginPolling();
  $('loginPanel').classList.add('hidden');
  const box = $('loginResult');
  if (r.status === 'ready') {
    const ck = r.checkin || {};
    const cls = ck.ok === false ? 'warn' : 'ok';
    box.className = `login-result ${cls}`;
    box.innerHTML = `<b>授权成功！</b> 已绑定账号「${esc(r.label)}」（ID：${esc(r.accountId)}）<br>${esc(ck.message || '账号已添加')}${ck.ok === false ? '（自动签到未成功，可稍后在下方点击「立即签到」重试）' : ''}
      <div class="login-result-actions"><button class="btn primary-soft small" id="loginAgainBtn">再授权下一个账号</button></div>`;
    box.classList.remove('hidden');
    $('loginLabel').value = '';
    toast('授权成功，账号已添加', 'ok');
    try { await loadOverview(); } catch (e) { if (e.unauthorized) handleAuthLost(); }
    loadModels();
  } else {
    box.className = 'login-result err';
    box.innerHTML = `${esc(r.error || '授权失败，请重新点击授权登录')}
      <div class="login-result-actions"><button class="btn small" id="loginAgainBtn">重新授权</button></div>`;
    box.classList.remove('hidden');
  }
}

async function cancelLogin() {
  const cur = state.login;
  stopLoginPolling();
  $('loginPanel').classList.add('hidden');
  if (cur) {
    try { await api('/api/admin/login/cancel', { method: 'POST', body: { id: cur.id } }); } catch {}
  }
  toast('已取消授权', '');
}

// ────── Account actions ──────
async function runAccountAction(btn, id, action) {
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = action === 'checkin' ? '签到中…' : action === 'status' ? '查询中…' : '刷新中…';
  try {
    if (action === 'checkin') {
      const r = await api(`/api/admin/accounts/${encodeURIComponent(id)}/checkin`, { method: 'POST' });
      const res = r.result || r;
      toast(res.message || (res.ok === false ? '签到失败' : '操作完成'), res.ok === false ? 'err' : (res.notAvailable ? 'warn' : 'ok'), 4500);
    } else if (action === 'status') {
      const r = await api(`/api/admin/accounts/${encodeURIComponent(id)}/status`, { method: 'POST' });
      const st = r.status || {};
      const parts = [st.todayCheckedIn ? '今日已签到' : '今日未签到'];
      if (st.streakDays != null) parts.push(`连续 ${st.streakDays} 天`);
      if (r.credits != null) parts.push(`剩余积分 ${r.credits}`);
      if (r.creditsError) parts.push(`积分查询失败：${r.creditsError}`);
      toast(parts.join(' · '), r.ok === false ? 'err' : 'ok', 5000);
    } else if (action === 'refresh') {
      const r = await api(`/api/admin/accounts/${encodeURIComponent(id)}/refresh`, { method: 'POST' });
      toast(r.message || 'Token 已刷新', 'ok');
    }
    try { await loadOverview(); } catch (e) { if (e.unauthorized) handleAuthLost(); }
  } catch (e) {
    handleErr(e);
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

async function checkinAll() {
  const btn = $('checkinAllBtn');
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = '正在签到…';
  try {
    const r = await api('/api/admin/checkin-all', { method: 'POST' });
    const results = r.results || [];
    if (!results.length) {
      toast('没有已启用的账号', 'warn');
    } else {
      const okCount = results.filter(x => x.ok !== false).length;
      const failCount = results.length - okCount;
      toast(`签到完成：${okCount}/${results.length} 个账号正常${failCount ? `，${failCount} 个失败` : ''}`, failCount ? 'warn' : 'ok', 5000);
    }
    try { await loadOverview(); } catch (e) { if (e.unauthorized) handleAuthLost(); }
  } catch (e) {
    handleErr(e);
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

async function deleteAccount(acc) {
  if (!confirm(`确定删除账号「${acc.label}」吗？删除后将不再自动签到。`)) return;
  try {
    await api(`/api/admin/accounts/${encodeURIComponent(acc.id)}`, { method: 'DELETE' });
    toast('账号已删除', 'ok');
    try { await loadOverview(); } catch (e) { if (e.unauthorized) handleAuthLost(); }
  } catch (e) {
    handleErr(e);
  }
}

// ────── Account modal ──────
function openAccountModal(acc) {
  $('modalTitle').textContent = acc ? '编辑账号' : '手动添加账号';
  $('accId').value = acc ? acc.id : '';
  $('accLabel').value = acc ? acc.label : '';
  $('accEdition').value = acc ? acc.edition : 'ai';
  $('accPrincipal').value = acc ? (acc.principal || '') : '';
  $('accProxy').value = acc ? (acc.proxyUrl || '') : '';
  fillNodeSelect($('accClashNode'), acc ? (acc.clashNode || '') : '');
  const tokenInput = $('accRefreshToken');
  tokenInput.value = '';
  tokenInput.placeholder = acc
    ? `已保存：${acc.refreshTokenPreview || '未设置'}（留空表示不修改）`
    : '粘贴 refreshToken（新账号必填）';
  $('accEnabled').checked = acc ? acc.enabled !== false : true;
  $('accCheckinEnabled').checked = acc ? acc.checkin?.enabled !== false : true;
  const defaults = state.data?.scheduler || {};
  $('accHour').value = acc?.checkin?.hour ?? defaults.defaultHour ?? 10;
  $('accMinute').value = acc?.checkin?.minute ?? defaults.defaultMinute ?? 0;
  $('accJitter').value = acc?.checkin?.jitterMinutes ?? defaults.jitterMinutes ?? 30;
  $('modal').classList.remove('hidden');
}

function closeAccountModal() {
  $('modal').classList.add('hidden');
}

async function saveAccount() {
  const id = $('accId').value;
  const token = $('accRefreshToken').value.trim();
  if (!id && !token) {
    toast('请填写 refreshToken，或使用上方的「授权登录」自动获取', 'warn', 4500);
    return;
  }
  const body = {
    label: $('accLabel').value.trim(),
    edition: $('accEdition').value,
    principal: $('accPrincipal').value.trim(),
    proxyUrl: $('accProxy').value.trim(),
    clashNode: $('accClashNode').value || '',
    enabled: $('accEnabled').checked,
    checkin: {
      enabled: $('accCheckinEnabled').checked,
      hour: Number($('accHour').value),
      minute: Number($('accMinute').value),
      jitterMinutes: Number($('accJitter').value)
    }
  };
  if (id) body.id = id;
  if (token) body.refreshToken = token;
  const btn = $('modalSave');
  btn.disabled = true;
  try {
    await api('/api/admin/accounts', { method: 'POST', body });
    closeAccountModal();
    toast(id ? '账号已更新' : '账号已添加', 'ok');
    try { await loadOverview(); } catch (e) { if (e.unauthorized) handleAuthLost(); }
  } catch (e) {
    handleErr(e);
  } finally {
    btn.disabled = false;
  }
}

// ────── Settings ──────
async function saveScheduler() {
  const btn = $('saveSchedulerBtn');
  btn.disabled = true;
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: {
        scheduler: {
          enabled: $('schedEnabled').checked,
          defaultHour: Number($('schedHour').value),
          defaultMinute: Number($('schedMinute').value),
          jitterMinutes: Number($('schedJitter').value),
          timezone: $('schedTimezone').value,
          retryMinutes: Number($('schedRetry').value),
          startupCheckin: $('schedStartup').checked
        }
      }
    });
    toast('自动签到设置已保存并生效', 'ok');
    try { await loadOverview(); } catch (e) { if (e.unauthorized) handleAuthLost(); }
  } catch (e) {
    handleErr(e);
  } finally {
    btn.disabled = false;
  }
}

async function saveServer() {
  const btn = $('saveServerBtn');
  btn.disabled = true;
  try {
    const r = await api('/api/admin/settings', {
      method: 'PUT',
      body: {
        server: {
          host: $('srvHost').value,
          port: Number($('srvPort').value),
          apiKey: $('srvApiKey').value.trim()
        },
        dataDir: $('srvDataDir').value.trim()
      }
    });
    state.key = r.server.apiKey || '';
    if (state.key) localStorage.setItem('wkbd_admin_key', state.key);
    else localStorage.removeItem('wkbd_admin_key');
    state.settingsFilled = false;
    toast(r.restartRequired ? '已保存。监听地址 / 端口 / 数据目录修改需重启服务后生效' : '服务设置已保存并生效', r.restartRequired ? 'warn' : 'ok', 5000);
    try { await loadOverview(); } catch (e) { if (e.unauthorized) handleAuthLost(); }
  } catch (e) {
    handleErr(e);
  } finally {
    btn.disabled = false;
  }
}

function generateKey() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  $('srvApiKey').value = `wkbd_${hex}`;
  toast('已生成新的随机密钥，记得点击保存', '');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制', 'ok', 1500);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('已复制', 'ok', 1500); } catch { toast('复制失败，请手动复制', 'err'); }
    ta.remove();
  }
}

// ────── Clash nodes ──────
function fillNodeSelect(sel, selected) {
  if (!sel) return;
  const nodes = state.clash.nodes || [];
  const cur = selected !== undefined ? selected : sel.value;
  const opts = ['<option value="">不使用（直连 / 自定义代理）</option>'];
  for (const n of nodes) {
    opts.push(`<option value="${esc(n.name)}">${esc(n.name)}${n.type ? `（${esc(n.type)}）` : ''}</option>`);
  }
  if (cur && !nodes.some(n => n.name === cur)) {
    opts.push(`<option value="${esc(cur)}">${esc(cur)}（当前绑定，不在节点列表中）</option>`);
  }
  sel.innerHTML = opts.join('');
  sel.value = cur || '';
}

function refreshNodeSelects() {
  fillNodeSelect($('loginClashNode'), $('loginClashNode').value || '');
  if ($('accClashNode')) fillNodeSelect($('accClashNode'), $('accClashNode').value || '');
}

function fillClashForm(settings) {
  const s = settings || {};
  $('clashEnabled').checked = s.enabled === true;
  $('clashSubUrl').value = s.subscriptionUrl || '';
  $('clashControllerUrl').value = s.controllerUrl || '';
  $('clashSecret').value = s.controllerSecret || '';
  $('clashGroup').value = s.groupName || '';
  $('clashProxyUrl').value = s.proxyUrl || '';
}

function applyClashState(r) {
  state.clash.status = r;
  state.clash.nodes = r.nodes || [];
  if (!state.clash.settingsFilled && r.settings) {
    fillClashForm(r.settings);
    state.clash.settingsFilled = true;
  }
  refreshNodeSelects();
  renderClashStatus(r);
}

function renderClashStatus(r) {
  const box = $('clashStatus');
  const list = $('clashNodeList');
  if (!box) return;
  const ctrl = r.controller || {};
  const sub = r.subscription || {};
  const lines = [];
  if (ctrl.ok) {
    lines.push(`<div><b>控制接口：已连接</b> ${esc(ctrl.url)} · 分组「${esc(ctrl.group)}」· 当前节点「${esc(ctrl.current || '未知')}」· 本地代理端口 ${esc(ctrl.port)}</div>`);
  } else {
    lines.push(`<div class="last-err">控制接口未连接：${esc(ctrl.error || '未知原因')}</div>`);
  }
  if (r.settings?.subscriptionUrl) {
    if (sub.ok) lines.push(`<div>订阅地址：已解析 ${esc(sub.count)} 个节点</div>`);
    else lines.push(`<div class="last-err">订阅地址解析失败：${esc(sub.error || '未知原因')}</div>`);
  } else {
    lines.push('<div class="muted">未填写订阅地址（仅使用控制接口读取节点）</div>');
  }
  if (r.settings && !r.settings.enabled) lines.push('<div class="muted">当前未启用节点切换：账号即使绑定了节点也不会切换</div>');
  lines.push(`<div class="muted">节点来源：${r.source === 'controller' ? 'Clash 控制接口' : r.source === 'subscription' ? '订阅地址解析' : '无'} · 共 ${esc((r.nodes || []).length)} 个节点</div>`);
  box.innerHTML = lines.join('');
  const nodes = r.nodes || [];
  if (!nodes.length) {
    list.innerHTML = '';
    return;
  }
  const cur = ctrl.current || '';
  list.innerHTML = nodes.map(n =>
    `<span class="clash-node ${n.name === cur ? 'current' : ''}" title="${esc(n.type || '')}">${esc(n.name)}${n.type ? `<small>${esc(n.type)}</small>` : ''}${n.name === cur ? ' ✓' : ''}</span>`
  ).join('');
}

async function loadClash(showError = false) {
  const box = $('clashStatus');
  if (box) box.textContent = '正在检测 Clash…';
  try {
    const r = await api('/api/admin/clash');
    applyClashState(r);
  } catch (e) {
    if (e.unauthorized) { handleAuthLost(); return; }
    if (box) box.innerHTML = `<div class="last-err">检测 Clash 失败：${esc(e.message || '未知错误')}</div>`;
    if (showError) handleErr(e);
  }
}

async function saveClash() {
  const btn = $('saveClashBtn');
  btn.disabled = true;
  btn.textContent = '正在保存并检测…';
  try {
    const r = await api('/api/admin/clash', {
      method: 'PUT',
      body: {
        enabled: $('clashEnabled').checked,
        subscriptionUrl: $('clashSubUrl').value.trim(),
        controllerUrl: $('clashControllerUrl').value.trim(),
        controllerSecret: $('clashSecret').value.trim(),
        groupName: $('clashGroup').value.trim(),
        proxyUrl: $('clashProxyUrl').value.trim()
      }
    });
    state.clash.settingsFilled = false;
    applyClashState(r);
    toast('Clash 设置已保存', 'ok');
  } catch (e) {
    handleErr(e);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存 Clash 设置';
  }
}

// ────── refreshToken share (export / import) ──────
function openShareModal(mode) {
  state.share.mode = mode;
  const isExport = mode === 'export';
  $('shareTitle').textContent = isExport ? '导出 refreshToken 分享码' : '导入 refreshToken';
  $('shareActionBtn').textContent = isExport ? '复制分享码' : '开始导入';
  $('shareResult').classList.add('hidden');
  $('shareResult').innerHTML = '';
  const ta = $('shareText');
  if (isExport) {
    $('shareDesc').innerHTML = '下面是包含所有账号 refreshToken 的分享码，对方复制后在「导入 refreshToken」里粘贴即可。<b>分享码等同于登录凭据，请只发给信任的人。</b>';
    ta.value = '正在生成分享码…';
    ta.readOnly = true;
    $('shareModal').classList.remove('hidden');
    api('/api/admin/accounts/export').then(r => {
      ta.value = r.text || '';
      const names = (r.accounts || []).map(a => `${a.label}（${a.edition === 'ai' ? '国际版' : '国内版'}）`).join('、');
      $('shareResult').innerHTML = `<div class="ok">已导出 ${esc(r.count)} 个账号：${esc(names)}</div>`;
      $('shareResult').classList.remove('hidden');
    }).catch(e => {
      ta.value = '';
      if (e.unauthorized) { $('shareModal').classList.add('hidden'); handleAuthLost(); return; }
      $('shareResult').innerHTML = `<div class="err">导出失败：${esc(e.message || '未知错误')}</div>`;
      $('shareResult').classList.remove('hidden');
    });
  } else {
    $('shareDesc').innerHTML = '支持三种格式：① 直接粘贴 <code>WKBD1.</code> 开头的分享码（可整段粘贴，自动识别）；② JSON（<code>{"accounts":[{"label":"备注","edition":"ai","refreshToken":"..."}]}</code>）；③ 逐行文本，每行一个账号，用 <code>|</code> 或全角 <code>｜</code> 分隔：<code>版本|备注名|refreshToken|用户ID</code>。版本填 <code>ai</code>/<code>国际</code>/<code>国际版</code> 或 <code>cn</code>/<code>国内</code>/<code>国内版</code>；只有 refreshToken 时直接写一行即可；两段时按 <code>备注名|refreshToken</code> 解析（第一段若是版本词则按 <code>版本|refreshToken</code>）；用户ID 可省略。以 <code>#</code> 开头的行会被忽略。导入时会自动校验 refreshToken，已存在的账号会更新而不是重复添加。';
    ta.value = '';
    ta.readOnly = false;
    $('shareModal').classList.remove('hidden');
    ta.focus();
  }
}

function closeShareModal() {
  $('shareModal').classList.add('hidden');
}

async function runImport() {
  const text = $('shareText').value.trim();
  if (!text) {
    toast('请先粘贴分享码或 refreshToken', 'warn');
    return;
  }
  const btn = $('shareActionBtn');
  const box = $('shareResult');
  btn.disabled = true;
  btn.textContent = '正在导入校验…';
  box.innerHTML = '<div class="muted">正在逐个校验 refreshToken，请稍候…</div>';
  box.classList.remove('hidden');
  try {
    const r = await api('/api/admin/accounts/import', { method: 'POST', body: { text } });
    const lines = [];
    lines.push(`<div class="${r.failed ? 'warn' : 'ok'}">导入完成：新增 ${esc(r.imported)} 个，更新 ${esc(r.updated)} 个，失败 ${esc(r.failed)} 个</div>`);
    for (const x of r.results || []) {
      if (x.ok) lines.push(`<div class="ok">✓ ${esc(x.label)}（${esc(x.accountId)}）：${esc(x.message)}</div>`);
      else lines.push(`<div class="err">✗ ${esc(x.label || x.refreshTokenPreview || '')}：${esc(x.message)}</div>`);
    }
    for (const w of r.parseErrors || []) lines.push(`<div class="warn">! ${esc(w)}</div>`);
    box.innerHTML = lines.join('');
    if (r.imported || r.updated) {
      toast(`导入完成：新增 ${r.imported}，更新 ${r.updated}`, r.failed ? 'warn' : 'ok', 4000);
      try { await loadOverview(); } catch (e) { if (e.unauthorized) handleAuthLost(); }
      loadModels();
    }
  } catch (e) {
    if (e.unauthorized) { closeShareModal(); handleAuthLost(); return; }
    box.innerHTML = `<div class="err">导入失败：${esc(e.message || '未知错误')}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '开始导入';
  }
}

// ────── Events ──────
async function loadModels() {
  const box = $('modelList');
  if (!box) return;
  const btn = $('loadModelsBtn');
  btn.disabled = true;
  box.innerHTML = '<div class="muted">正在获取可用模型…</div>';
  try {
    const r = await api('/api/admin/models');
    renderModels(r);
  } catch (e) {
    if (e.unauthorized) { handleAuthLost(); return; }
    box.innerHTML = `<div class="muted">获取模型列表失败：${esc(e.message || '未知错误')}</div>`;
  } finally {
    btn.disabled = false;
  }
}

function renderModels(r) {
  const box = $('modelList');
  const models = r.models || [];
  const errs = (r.errors || []).map(x =>
    `<div class="model-err">账号「${esc(x.label)}」（${esc(x.accountId)}）未获取到模型：${esc(x.error)}</div>`
  ).join('');
  if (!models.length) {
    box.innerHTML = `<div class="muted">暂无可用模型。请先完成账号授权登录并确认账号已启用。</div>${errs}`;
    return;
  }
  const rows = models.map(m => {
    const meta = [];
    if (m.contextWindow) meta.push(`上下文 ${esc(m.contextWindow)}`);
    if (m.supportsToolCall) meta.push('支持工具调用');
    if (m.supportsImages) meta.push('支持图片');
    meta.push(`${m.accounts.length} 个账号可用`);
    return `<div class="model-row">
      <div class="model-main">
        <code class="model-id">${esc(m.id)}</code>
        ${m.name && m.name !== m.id ? `<span class="muted small">${esc(m.name)}</span>` : ''}
        ${m.description ? `<span class="model-desc muted small">${esc(m.description)}</span>` : ''}
        <span class="model-meta muted small">${meta.join(' · ')}</span>
      </div>
      <button class="btn ghost small copy-btn" data-copy-text="${esc(m.id)}">复制</button>
    </div>`;
  }).join('');
  box.innerHTML = rows + errs;
}

function bindEvents() {
  $('lockBtn').addEventListener('click', unlock);
  $('lockKey').addEventListener('keydown', e => { if (e.key === 'Enter') unlock(); });

  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const name = tab.dataset.tab;
      document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('hidden', p.id !== `tab-${name}`));
    });
  });

  $('refreshBtn').addEventListener('click', async () => {
    try { await loadOverview(); toast('已刷新', 'ok', 1500); } catch (e) { handleErr(e); }
  });

  $('loginBtn').addEventListener('click', startLogin);
  $('loginCancelBtn').addEventListener('click', cancelLogin);
  $('loginResult').addEventListener('click', e => {
    if (e.target.closest('#loginAgainBtn')) {
      $('loginResult').classList.add('hidden');
      startLogin();
    }
  });
  $('checkinAllBtn').addEventListener('click', checkinAll);
  $('addAccountBtn').addEventListener('click', () => openAccountModal(null));
  $('exportShareBtn').addEventListener('click', () => openShareModal('export'));
  $('importShareBtn').addEventListener('click', () => openShareModal('import'));

  $('shareClose').addEventListener('click', closeShareModal);
  $('shareCloseBtn').addEventListener('click', closeShareModal);
  $('shareModal').addEventListener('click', e => { if (e.target === $('shareModal')) closeShareModal(); });
  $('shareCopyBtn').addEventListener('click', () => {
    const v = $('shareText').value.trim();
    if (!v) { toast('没有可复制的内容', 'warn'); return; }
    copyText(v);
  });
  $('shareActionBtn').addEventListener('click', () => {
    if (state.share.mode === 'export') {
      const v = $('shareText').value.trim();
      if (!v) { toast('分享码尚未生成', 'warn'); return; }
      copyText(v);
    } else {
      runImport();
    }
  });

  $('saveClashBtn').addEventListener('click', saveClash);
  $('refreshClashBtn').addEventListener('click', () => loadClash(true));

  $('accountList').addEventListener('click', e => {
    const btn = e.target.closest('button[data-action]');
    if (!btn || !state.data) return;
    const id = btn.dataset.id;
    const action = btn.dataset.action;
    const acc = (state.data.accounts || []).find(a => a.id === id);
    if (!acc) return;
    if (action === 'edit') openAccountModal(acc);
    else if (action === 'delete') deleteAccount(acc);
    else runAccountAction(btn, id, action);
  });

  $('modalClose').addEventListener('click', closeAccountModal);
  $('modalCancel').addEventListener('click', closeAccountModal);
  $('modalSave').addEventListener('click', saveAccount);
  $('modal').addEventListener('click', e => { if (e.target === $('modal')) closeAccountModal(); });

  $('saveSchedulerBtn').addEventListener('click', saveScheduler);
  $('saveServerBtn').addEventListener('click', saveServer);
  $('genKeyBtn').addEventListener('click', generateKey);
  $('loadModelsBtn').addEventListener('click', loadModels);

  document.addEventListener('click', e => {
    const btn = e.target.closest('.copy-btn');
    if (!btn) return;
    if (btn.dataset.copyText) { copyText(btn.dataset.copyText); return; }
    const target = $(btn.dataset.copyTarget);
    if (target) copyText(target.textContent);
  });

  // 后台每 15 秒刷新一次状态（不打断正在编辑的表单/弹窗）
  setInterval(async () => {
    if (!state.key || !state.data || document.hidden) return;
    if (!$('modal').classList.contains('hidden') || state.login) return;
    try { await loadOverview(); } catch (e) { if (e.unauthorized) handleAuthLost(); }
  }, 15000);
}

async function init() {
  bindEvents();
  const params = new URLSearchParams(location.search);
  const urlKey = params.get('key');
  if (urlKey) {
    state.key = urlKey;
    localStorage.setItem('wkbd_admin_key', urlKey);
    history.replaceState(null, '', location.pathname);
  }
  try {
    await loadOverview();
    showApp();
    loadModels();
    loadClash();
  } catch (e) {
    if (e.unauthorized) showLock();
    else showLock(e.message || '无法连接服务');
  }
}

document.addEventListener('DOMContentLoaded', init);
