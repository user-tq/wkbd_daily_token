import { createServer } from 'node:http';
import { logger } from './logger.mjs';
import { chatCompletions, listModels, classifyError, prepareChatBody, refreshToken } from './workbuddy.mjs';

// Round-robin iterator over enabled accounts
function roundRobin(accounts) {
  let idx = 0;
  return {
    next() {
      if (!accounts.length) return null;
      const a = accounts[idx % accounts.length];
      idx++;
      return a;
    }
  };
}

export function createGateway(cfg, { accountsStore }) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;

    // ────── CORS ──────
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');

    if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }

    // ────── API Key check (except /health) ──────
    const apiKey = cfg.server.apiKey;
    if (apiKey && !['/health'].includes(pathname)) {
      const auth = req.headers.authorization || '';
      const given = auth.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('apiKey');
      if (given !== apiKey) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: { message: 'Unauthorized', type: 'auth_error' } }));
        return;
      }
    }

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
    if (req.method === 'GET' && pathname === '/v1/models') {
      const accounts = accountsStore.list().filter(a => a.enabled);
      const rr = roundRobin(accounts);
      const first = rr.next();
      if (!first) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ object: 'list', data: [] }));
        return;
      }
      try {
        // ensure token fresh
        let account = first;
        if (!account.credentials?.accessToken) throw new Error('no token');
        try {
          const list = await listModels(account);
          const data = list.map(m => ({
            id: `${account.id}/${m.id}`,
            object: 'model',
            owned_by: account.edition,
            name: m.name,
            context_window: m.contextWindow,
            supports_tool_call: m.supportsToolCall
          }));
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ object: 'list', data }));
        } catch (e) {
          // try refresh + retry once
          const refreshed = await accountsStore.refresh(account.id);
          const list = await listModels(refreshed);
          const data = list.map(m => ({ id: `${account.id}/${m.id}`, object: 'model', owned_by: account.edition, name: m.name }));
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ object: 'list', data }));
        }
      } catch (e) {
        logger.error('[models] failed:', e.message || e.code);
        res.statusCode = 502;
        res.end(JSON.stringify({ error: { message: e.message || 'Failed to fetch models', type: 'provider_error' } }));
      }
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

      const allEnabled = accountsStore.list().filter(a => a.enabled);
      if (!allEnabled.length) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: { message: 'No enabled accounts', type: 'config_error' } }));
        return;
      }

      // Model may be "<account-id>/<workbuddy-model>" — pin that account first
      // and strip the prefix before forwarding. Plain model ids go round-robin.
      const requestedModel = typeof body.model === 'string' ? body.model : '';
      const slash = requestedModel.indexOf('/');
      const pinned = slash > 0 ? allEnabled.find(a => a.id === requestedModel.slice(0, slash)) : null;
      if (pinned) body.model = requestedModel.slice(slash + 1);
      const candidates = pinned ? [pinned, ...allEnabled.filter(a => a.id !== pinned.id)] : allEnabled;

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
        for (const [k, v] of upstreamRes.headers.entries()) {
          res.setHeader(k, v);
        }
        if (upstreamRes.body) {
          upstreamRes.body.pipe(res);
          // wait for pipe to finish
          await new Promise((resolve) => {
            upstreamRes.body.on('end', resolve);
            upstreamRes.body.on('error', resolve);
            res.on('close', resolve);
          });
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
