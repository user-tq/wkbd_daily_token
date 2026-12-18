import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { logger } from './logger.mjs';
import { chatCompletions, listModels, classifyError, prepareChatBody, sanitizeMessages, refreshToken } from './workbuddy.mjs';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'public');
const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' }
};
const PUBLIC_PATHS = new Set(['/health', '/favicon.ico', ...Object.keys(STATIC_FILES)]);

export function createGateway(cfg, { accountsStore, admin }) {
  // Rotates starting account across requests when model is given without an account prefix
  let rrCounter = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;

    // ────── CORS ──────
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Admin-Key');

    if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }

    // ────── Static admin page (no auth) ──────
    if (req.method === 'GET' && pathname === '/favicon.ico') { res.statusCode = 204; res.end(); return; }
    if (req.method === 'GET' && STATIC_FILES[pathname]) {
      try {
        const content = await readFile(join(PUBLIC_DIR, STATIC_FILES[pathname].file));
        res.statusCode = 200;
        res.setHeader('Content-Type', STATIC_FILES[pathname].type);
        res.setHeader('Cache-Control', 'no-cache');
        res.end(content);
      } catch (e) {
        logger.warn('[static] failed to read', pathname, e.message);
        res.statusCode = 500;
        res.end('Admin page assets not found');
      }
      return;
    }

    // ────── API Key check (except /health and static page) ──────
    const apiKey = cfg.server.apiKey;
    if (apiKey && !PUBLIC_PATHS.has(pathname)) {
      const auth = req.headers.authorization || '';
      const given = auth.startsWith('Bearer ')
        ? auth.slice(7)
        : (req.headers['x-admin-key'] || url.searchParams.get('apiKey'));
      if (given !== apiKey) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: { message: 'Unauthorized', type: 'auth_error' } }));
        return;
      }
    }

    // ────── Admin API ──────
    if (admin && await admin.handle(req, res, url)) return;

    // ────── /health ──────
    if (req.method === 'GET' && pathname === '/health') {
      const allAccounts = accountsStore.list();
      const enabled = allAccounts.filter(a => a.enabled);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        status: 'ok',
        version: '0.1.0',
        accounts: { total: allAccounts.length, enabled: enabled.length }
      }));
      return;
    }

    // ────── /v1/models ──────
    // Aggregates models across all enabled accounts, deduped, plain model ids
    // (no account prefix — gateway auto-rotates accounts on chat requests).
    if (req.method === 'GET' && pathname === '/v1/models') {
      const accounts = accountsStore.list().filter(a => a.enabled);
      const seen = new Map();
      for (const acc of accounts) {
        try {
          let account = acc;
          if (!account.credentials?.accessToken) {
            if (!account.credentials?.refreshToken) continue;
            account = await accountsStore.refresh(account.id);
          }
          let list;
          try {
            list = await listModels(account);
          } catch (e) {
            if (!account.credentials?.refreshToken) throw e;
            const refreshed = await accountsStore.refresh(account.id);
            list = await listModels(refreshed);
          }
          for (const m of list) {
            if (!seen.has(m.id)) {
              seen.set(m.id, {
                id: m.id,
                object: 'model',
                owned_by: m.family || 'workbuddy',
                name: m.name,
                context_window: m.contextWindow,
                supports_tool_call: m.supportsToolCall
              });
            }
          }
        } catch (e) {
          logger.warn(`[models] ${acc.id} failed:`, e.message || e.code);
        }
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: [...seen.values()] }));
      return;
    }

    // ────── /v1/chat/completions ──────
    if (req.method === 'POST' && pathname === '/v1/chat/completions') {
      let body;
      try {
        const raw = await new Promise((resolve, reject) => {
          const chunks = [];
          req.on('data', c => chunks.push(c));
          req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
          req.on('error', reject);
        });
        body = JSON.parse(raw);
      } catch (e) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }));
        return;
      }

      // Strip empty-content messages before forwarding (upstream rejects them with 11151)
      if (Array.isArray(body.messages)) {
        const before = body.messages.length;
        body.messages = sanitizeMessages(body.messages);
        if (body.messages.length !== before) {
          logger.warn(`[chat] dropped ${before - body.messages.length} empty message(s) from request`);
        }
        if (!body.messages.length) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: '对话中没有有效消息（所有消息内容均为空）', type: 'invalid_request_error' } }));
          return;
        }
      }

      const allEnabled = accountsStore.list().filter(a => a.enabled);
      if (!allEnabled.length) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: { message: 'No enabled accounts', type: 'config_error' } }));
        return;
      }

      // Model may be "<account-id>/<workbuddy-model>" — pin that account first
      // and strip the prefix before forwarding. Plain model ids auto-rotate
      // across accounts (round-robin starting point per request) with failover.
      const requestedModel = typeof body.model === 'string' ? body.model : '';
      const slash = requestedModel.indexOf('/');
      const pinned = slash > 0 ? allEnabled.find(a => a.id === requestedModel.slice(0, slash)) : null;
      if (pinned) body.model = requestedModel.slice(slash + 1);
      let candidates;
      if (pinned) {
        candidates = [pinned, ...allEnabled.filter(a => a.id !== pinned.id)];
      } else {
        const start = rrCounter++ % allEnabled.length;
        candidates = [...allEnabled.slice(start), ...allEnabled.slice(0, start)];
      }

      // Try each account with failover on credit exhaustion / 429 / 401
      const used = new Set();
      async function tryNext() {
        if (used.size >= candidates.length) return null;
        // pick next unused account
        let account;
        for (const a of candidates) {
          if (!used.has(a.id)) { account = a; break; }
        }
        used.add(account.id);

        // ensure token
        let current = account;
        try {
          if (!current.credentials?.accessToken) {
            // no access token yet — refresh once from refreshToken
            if (!current.credentials?.refreshToken) throw { code: 'NO_TOKEN' };
            current = await accountsStore.refresh(account.id);
          } else if (current.credentials.expiresAtMs && current.credentials.expiresAtMs - Date.now() < 3600*1000) {
            current = await accountsStore.refresh(account.id);
          }
        } catch (e) {
          logger.warn(`[chat] ${account.id} token issue (${e.code || e.message}), skipping`);
          return tryNext();
        }

        // make request
        let fetchErr;
        let upstreamRes;
        try {
          upstreamRes = await chatCompletions(current, body, { timeoutMs: 300000 });
        } catch (e) {
          fetchErr = e;
        }

        if (fetchErr) {
          logger.warn(`[chat] ${account.id} network error:`, fetchErr.message || fetchErr.code);
          return tryNext();
        }

        const status = upstreamRes.status;
        const isOk = upstreamRes.ok;

        // Non-OK — read error body and classify
        if (!isOk) {
          let bodyText = '';
          try { bodyText = await upstreamRes.text(); } catch {}
          const kind = classifyError(status, bodyText);
          logger.warn(`[chat] ${account.id} upstream ${status} kind=${kind}`);

          // terminal (session dead / hard credit / policy) — don't retry this account
          if (kind === 'session_dead') {
            logger.error(`[chat] ${account.id} session dead, needs re-login`);
            try { await accountsStore.markDead(account.id); } catch {}
          }
          if (kind === 'hard_credit' || kind === 'session_dead' || kind === 'policy_reject') {
            return tryNext(); // move to next account
          }
          // 429 / 5xx — also failover
          if (kind === 'soft_rate' || kind === 'server') {
            return tryNext();
          }
          // client / unknown — surface to caller
          res.statusCode = status;
          res.setHeader('Content-Type', 'application/json');
          res.end(bodyText || JSON.stringify({ error: { message: `Upstream error ${status}`, type: 'provider_error' } }));
          return { handed: true };
        }

        // OK — stream through
        res.statusCode = 200;
        const SKIP_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive']);
        for (const [k, v] of upstreamRes.headers.entries()) {
          if (!SKIP_HEADERS.has(k.toLowerCase())) res.setHeader(k, v);
        }
        if (upstreamRes.body) {
          const reader = upstreamRes.body.getReader();
          let closed = false;
          res.on('close', () => {
            closed = true;
            reader.cancel().catch(() => {});
          });
          try {
            while (!closed) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!res.write(value)) {
                await new Promise(resolve => {
                  res.once('drain', resolve);
                  res.once('close', resolve);
                });
              }
            }
          } catch (e) {
            logger.warn('[chat] stream interrupted:', e.message || e.code);
          }
          if (!res.writableEnded) res.end();
        } else {
          res.end();
        }
        return { handed: true };
      }

      const result = await tryNext();
      if (!result) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: { message: 'All accounts failed (exhausted or token issues)', type: 'provider_unavailable' } }));
      } else if (!result.handed) {
        // already handled upstream
      }
      return;
    }

    // ────── 404 ──────
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: `Not found: ${pathname}`, type: 'invalid_request_error' } }));
  });

  function start() {
    const { host, port } = cfg.server;
    server.listen(port, host, () => {
      logger.info(`[gateway] Listening on ${host}:${port}`);
      if (cfg.server.apiKey) {
        logger.info(`[gateway] API key enabled (pass via Authorization: Bearer ...)`);
      } else {
        logger.warn(`[gateway] NO API KEY configured — anyone on LAN can access. Set server.apiKey in config.`);
      }
    });
  }

  function stop() {
    return new Promise(resolve => server.close(resolve));
  }

  return { start, stop };
}
