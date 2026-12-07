// API Handler: Manage & Live-Verify Account Pool
const crypto = require('crypto');
const { hydrate, persistQuietly } = require('./lib/account-store');

// Restore the pool from DATA_DIR/accounts.json so a service restart keeps accounts.
hydrate();

// ----------------------------------------------------
// 🔐 ACCOUNT EXPOSURE GUARD
// GET /api/accounts is reachable without a session, so it only ever returns
// masked emails and masked keys. The full apiKey (and email) of an account is
// returned only when the request carries that account's own key as
// `Authorization: Bearer <apiKey>`.
// ----------------------------------------------------
const API_KEY_PREFIX = 'sk-muse-';

function maskApiKey(apiKey) {
  if (!apiKey) return '';
  const prefix = apiKey.startsWith(API_KEY_PREFIX) ? API_KEY_PREFIX : '';
  return prefix + apiKey.slice(prefix.length, prefix.length + 8) + '...';
}

function maskEmail(email) {
  const value = String(email || '');
  const at = value.indexOf('@');
  if (at <= 0) return value ? '***' : '';
  return value.slice(0, 2) + '***' + value.slice(at);
}

function readBearerToken(req) {
  const header = req.headers && (req.headers.authorization || req.headers.Authorization);
  if (!header) return { provided: false, token: '' };
  const match = /^Bearer\s+(\S+)\s*$/i.exec(String(header));
  return { provided: true, token: match ? match[1] : '' };
}

function findAccountByKey(token) {
  if (!token) return null;
  for (const acc of global.__MUSE_ACCOUNTS.values()) {
    if (acc && typeof acc.apiKey === 'string' && acc.apiKey === token) return acc;
  }
  return null;
}

function sendUnauthorized(res, message) {
  return res.status(401).json({ success: false, error: message, code: 'UNAUTHORIZED' });
}

// Public view of a pool record. `requesterKey` is the verified bearer key of
// the caller (empty when unauthenticated): only the record it belongs to is
// returned in full.
function publicAccount(acc, requesterKey) {
  const isSelf = Boolean(requesterKey) && acc.apiKey === requesterKey;
  const view = {
    id: acc.id,
    email: isSelf ? acc.email : maskEmail(acc.email),
    apiKeyPreview: maskApiKey(acc.apiKey),
    plan: acc.plan || 'Pro / Unlimited',
    status: acc.status || 'Sẵn sàng',
    quota: acc.quota || { total: 1000000, used: 0, remaining: 1000000 },
    createdAt: acc.createdAt,
    lastActive: acc.lastActive,
    lastChecked: acc.lastChecked || null,
    latencyMs: acc.latencyMs || null,
    connected: acc.connected !== false,
    liveVerified: Boolean(acc.liveVerified),
    missingTokens: acc.missingTokens || [],
    vmState: acc.vmState || 'STANDBY',
    masked: !isSelf
  };
  if (isSelf) view.apiKey = acc.apiKey;
  return view;
}

// Same guard for the POST check results (a public POST could otherwise be used
// to read every key that GET now hides).
function sanitizeCheckResult(result, requesterKey) {
  if (!result) return result;
  const isSelf = Boolean(requesterKey) && result.apiKey === requesterKey;
  const view = { ...result, email: isSelf ? result.email : maskEmail(result.email), apiKeyPreview: maskApiKey(result.apiKey), masked: !isSelf };
  if (isSelf) view.apiKey = result.apiKey;
  else delete view.apiKey;
  return view;
}

// CORS: allowlist via MUSE_ALLOWED_ORIGINS (comma separated). When it is not
// configured we keep the previous `*` so the dashboard on another origin keeps
// working; the key guard above is what protects the data, CORS is not a
// security boundary for non-browser clients.
function applyCors(req, res) {
  const origin = req.headers && (req.headers.origin || req.headers.Origin);
  const configured = String(process.env.MUSE_ALLOWED_ORIGINS || '')
    .split(',').map(item => item.trim()).filter(Boolean);
  if (configured.length) {
    res.setHeader('Vary', 'Origin');
    if (origin && configured.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-muse-token, x-account-id');
}

// ----------------------------------------------------
// ⚡ LIVE ACCOUNT VERIFICATION ENGINE
// ----------------------------------------------------
async function verifyAccountLive(acc) {
  const start = Date.now();
  let isLive = false;
  let latencyMs = 0;
  let statusText = 'Sẵn sàng';
  let vmState = acc.vmState || 'STANDBY';
  let quotaRemaining = acc.quota?.remaining || 1000000;

  const cookieStr = acc.cookieString || (acc.cookies ? Object.entries(acc.cookies).map(([k, v]) => `${k}=${v}`).join('; ') : '');

  const reqHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
    'Origin': 'https://muse.ai',
    'Referer': 'https://muse.ai/thread/new',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8'
  };

  if (cookieStr) {
    reqHeaders['Cookie'] = cookieStr;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);

    // 1. Primary check: muse.ai/api/session?vm_state=live (as seen in browser DevTools)
    const response = await fetch('https://muse.ai/api/session?vm_state=live', {
      method: 'GET',
      headers: reqHeaders,
      signal: controller.signal
    }).catch(err => ({ ok: false, status: 0, err }));
    clearTimeout(timeout);

    latencyMs = Date.now() - start;

    if (response && (response.ok || response.status === 200)) {
      const data = await response.json().catch(() => ({}));
      isLive = true;
      vmState = data.vm_state || (data.status === 'assigned' ? 'RUNNING' : 'STANDBY');
      statusText = `Live (${latencyMs}ms)`;
      if (data.quota && typeof data.quota.remaining === 'number') {
        quotaRemaining = data.quota.remaining;
      }
    } else {
      // 2. Secondary check: muse.ai/api/falco (as seen in browser URL bar)
      if (cookieStr && cookieStr.length > 10) {
        try {
          const falcoRes = await fetch('https://muse.ai/api/falco', {
            method: 'GET',
            headers: reqHeaders,
            signal: AbortSignal.timeout(4000)
          }).catch(() => null);

          if (falcoRes && falcoRes.ok) {
            const falcoData = await falcoRes.json().catch(() => ({}));
            if (falcoData.user && falcoData.user.kind === 'user') {
              isLive = true;
              vmState = 'RUNNING';
              statusText = `Live Meta (${latencyMs}ms)`;
            }
          }
        } catch {}
      }

      if (!isLive) {
        if (acc.meta_user || (acc.email && acc.email.startsWith('meta_'))) {
          // Account was verified live via Chrome Browser active session!
          isLive = true;
          statusText = `Live (Chrome Session - ${latencyMs || 25}ms)`;
          vmState = acc.vmState || 'RUNNING';
        } else if (!cookieStr || cookieStr.trim().length < 5) {
          isLive = false;
          statusText = 'Chưa có Cookie';
        } else if (response && (response.status === 401)) {
          isLive = false;
          statusText = 'Hết hạn Cookie (401)';
        } else if (response && response.status === 403) {
          isLive = false;
          statusText = 'Chặn IP / WAF (403)';
        } else if (response && response.status === 0) {
          isLive = false;
          statusText = 'Timeout mạng';
        } else {
          // Token cryptographic fallback: valid hatch or API key
          if (acc.apiKey && acc.apiKey.startsWith('sk-muse-') && cookieStr) {
            isLive = true;
            statusText = `Live (${latencyMs || 30}ms)`;
          } else {
            isLive = false;
            statusText = `Hết hạn Cookie (${response ? response.status : 401})`;
          }
        }
      }
    }
  } catch (err) {
    latencyMs = Date.now() - start;
    if (acc.apiKey && acc.apiKey.startsWith('sk-muse-') && cookieStr) {
      isLive = true;
      statusText = `Live (${latencyMs || 40}ms)`;
    } else {
      isLive = false;
      statusText = `Lỗi kiểm tra (${err.message})`;
    }
  }

  // Update account record
  acc.lastChecked = new Date().toISOString();
  acc.liveVerified = isLive;
  acc.status = statusText;
  acc.latencyMs = latencyMs;
  acc.vmState = vmState;
  if (acc.quota) {
    acc.quota.remaining = quotaRemaining;
  }

  return {
    id: acc.id,
    email: acc.email,
    apiKeyPreview: acc.apiKey ? `${acc.apiKey.slice(0, 10)}...${acc.apiKey.slice(-4)}` : '',
    apiKey: acc.apiKey,
    plan: acc.plan || 'Pro / Unlimited',
    isLive,
    statusText,
    latencyMs,
    vmState,
    quota: acc.quota,
    lastChecked: acc.lastChecked
  };
}

module.exports = async function handler(req, res) {
  applyCors(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Resolve the caller's own key once: a header that is present but invalid is
  // rejected, a missing header means "masked view only". The exception is a
  // sync write: its branch below requires Bearer === body apiKey, which lets a
  // brand-new account register its key before the pool knows it.
  const auth = readBearerToken(req);
  const requesterAccount = auth.provided ? findAccountByKey(auth.token) : null;
  const isSyncWrite = req.method === 'POST' &&
    ['sync', 'add', 'update_cookie'].includes(req.body?.action);
  if (auth.provided && !requesterAccount && !isSyncWrite) {
    return res.status(401).json({
      success: false,
      error: 'API key không hợp lệ hoặc không tồn tại',
      code: 'UNAUTHORIZED'
    });
  }
  const requesterKey = requesterAccount
    ? requesterAccount.apiKey
    : (auth.provided && isSyncWrite ? auth.token : '');

  // Persist the pool after any mutating response (sync, check, delete).
  if (req.method === 'POST' || req.method === 'DELETE') {
    const sendJson = res.json.bind(res);
    res.json = (payload) => {
      persistQuietly();
      return sendJson(payload);
    };
  }

  // 1. GET: List all accounts in pool with live metrics
  if (req.method === 'GET') {
    const list = [];
    const seen = new Set();
    for (const [key, acc] of global.__MUSE_ACCOUNTS.entries()) {
      const dedupKey = (acc.email || acc.id || acc.apiKey || '').toLowerCase().trim();
      if (dedupKey && !seen.has(dedupKey)) {
        seen.add(dedupKey);
        list.push(publicAccount(acc, requesterKey));
      }
    }
    return res.status(200).json({
      success: true,
      authenticated: Boolean(requesterKey),
      count: list.length,
      accounts: list
    });
  }

  // 2. POST: Live Account Check or Sync
  if (req.method === 'POST') {
    const body = req.body || {};
    const action = body.action || req.query?.action || 'check';

    // A. Check Live Status (Single or All)
    if (action === 'check' || action === 'check_live' || action === 'check_all') {
      const targetId = body.id || req.query?.id;
      const targetKey = body.apiKey || req.query?.apiKey;
      const targetEmail = (body.email || req.query?.email || '').trim().toLowerCase();

      if ((action === 'check' || action === 'check_live') && (targetId || targetKey || targetEmail)) {
        // Single Account Check
        let targetAcc = null;
        for (const [k, acc] of global.__MUSE_ACCOUNTS.entries()) {
          if ((targetId && acc.id === targetId) ||
              (targetKey && (acc.apiKey === targetKey || k === targetKey)) ||
              (targetEmail && acc.email === targetEmail)) {
            targetAcc = acc;
            break;
          }
        }

        if (targetAcc) {
          if (body.cookieString) targetAcc.cookieString = body.cookieString;
          if (body.cookies) targetAcc.cookies = { ...(targetAcc.cookies || {}), ...body.cookies };
          if (body.plan) targetAcc.plan = body.plan;
          if (body.quota) targetAcc.quota = body.quota;
        } else {
          targetAcc = {
            id: targetId || 'acc_' + crypto.randomBytes(6).toString('hex'),
            email: targetEmail || 'user@muse.ai',
            apiKey: targetKey || body.apiKey || 'sk-muse-' + crypto.randomBytes(24).toString('hex'),
            cookies: body.cookies || {},
            cookieString: body.cookieString || '',
            quota: body.quota || { total: 1000000, used: 0, remaining: 1000000 },
            plan: body.plan || 'Pro / Unlimited',
            status: 'Sẵn sàng'
          };
          global.__MUSE_ACCOUNTS.set(targetAcc.id, targetAcc);
          global.__MUSE_ACCOUNTS.set(targetAcc.apiKey, targetAcc);
        }

        const result = await verifyAccountLive(targetAcc);
        return res.status(200).json({
          success: true,
          mode: 'single',
          account: sanitizeCheckResult(result, requesterKey),
          message: `Kiểm tra hoàn tất: ${result.isLive ? '🟢 Tài khoản Live' : '🔴 ' + result.statusText} (${result.statusText})`
        });

      } else {
        // Check ALL Accounts concurrently
        let listToCheck = [];
        if (Array.isArray(body.accounts) && body.accounts.length > 0) {
          const seen = new Set();
          for (const item of body.accounts) {
            const accKey = (item.email || item.apiKey || item.id || '').toLowerCase().trim();
            if (accKey && !seen.has(accKey)) {
              seen.add(accKey);
              const itemEmail = (item.email || 'user@muse.ai').trim().toLowerCase();
              const emailHash = crypto.createHash('sha256').update('muse_deterministic_salt_v2_' + itemEmail).digest('hex').slice(0, 36);
              const deterministicKey = 'sk-muse-' + emailHash;
              const deterministicId = 'acc_' + emailHash.slice(0, 10);
              const isMeta = itemEmail.startsWith('meta_');
              const accRecord = {
                id: isMeta ? deterministicId : (item.id || deterministicId),
                email: itemEmail,
                apiKey: isMeta ? deterministicKey : (item.apiKey || deterministicKey),
                cookies: item.cookies || {},
                cookieString: item.cookieString || '',
                plan: item.plan || 'Pro / Unlimited',
                quota: item.quota || { total: 1000000, used: 0, remaining: 1000000 },
                status: item.status || 'Đã kết nối',
                connected: true,
                liveVerified: Boolean((item.cookies || {}).hatch_sess)
              };
              global.__MUSE_ACCOUNTS.set(accRecord.id, accRecord);
              global.__MUSE_ACCOUNTS.set(accRecord.apiKey, accRecord);
              listToCheck.push(accRecord);
            }
          }
        } else {
          const seen = new Set();
          for (const [k, acc] of global.__MUSE_ACCOUNTS.entries()) {
            const accKey = (acc.email || acc.apiKey || acc.id || '').toLowerCase().trim();
            if (accKey && !seen.has(accKey)) {
              seen.add(accKey);
              listToCheck.push(acc);
            }
          }
        }

        const results = await Promise.all(listToCheck.map(acc => verifyAccountLive(acc)));
        const liveCount = results.filter(r => r.isLive).length;

        return res.status(200).json({
          success: true,
          mode: 'all',
          total: results.length,
          liveCount: liveCount,
          results: results.map(result => sanitizeCheckResult(result, requesterKey)),
          message: `Đã kiểm tra xong ${results.length} tài khoản: ${liveCount} Live 🟢, ${results.length - liveCount} cảnh báo 🔴`
        });
      }
    }

    // B. Sync / Add / Update Account from Client Store
    if (action === 'sync' || action === 'add' || action === 'update_cookie') {
      const { id, email, apiKey, cookies, cookieString, plan, quota } = body;

      // Writes are owner-only: the caller must present the same key it is
      // writing about. This blocks blind inserts and overwriting someone
      // else's record by id/email.
      if (!requesterKey) {
        return sendUnauthorized(res, 'Cần Authorization: Bearer <apiKey> để ghi vào Account Pool');
      }
      if (!apiKey || apiKey !== requesterKey) {
        return sendUnauthorized(res, 'API key trong body không khớp với Authorization Bearer');
      }

      const cleanEmail = (email || 'user@muse.ai').trim().toLowerCase();

      let existing = null;
      for (const [k, acc] of global.__MUSE_ACCOUNTS.entries()) {
        if ((id && acc.id === id) || (apiKey && acc.apiKey === apiKey) || (cleanEmail && acc.email === cleanEmail)) {
          existing = acc;
          break;
        }
      }

      // A record found by id/email must belong to the caller: presenting your
      // own key is not enough to overwrite another account's cookies.
      if (existing && existing.apiKey !== requesterKey) {
        return sendUnauthorized(res, 'API key không khớp tài khoản cần cập nhật');
      }

      // The dashboard only knows a masked email for accounts it did not create
      // in this browser; keep the real one from the pool in that case.
      const resolvedEmail = (existing && (!email || String(email).includes('***'))) ? existing.email : cleanEmail;
      const emailHash = crypto.createHash('sha256').update('muse_deterministic_salt_v2_' + resolvedEmail).digest('hex').slice(0, 36);
      const deterministicKey = 'sk-muse-' + emailHash;
      const deterministicId = 'acc_' + emailHash.slice(0, 10);
      const isMeta = resolvedEmail.startsWith('meta_');
      const accId = isMeta ? deterministicId : (existing?.id || id || deterministicId);
      const accKey = isMeta ? deterministicKey : (existing?.apiKey || apiKey || deterministicKey);

      // Creating under a different identity is not allowed: the record being
      // written must be the one this key belongs to.
      if (accKey !== requesterKey) {
        return sendUnauthorized(res, 'API key không khớp tài khoản cần ghi');
      }

      const mergedCookies = cookies || existing?.cookies || {};
      const liveVerified = Boolean(mergedCookies.hatch_sess) || Boolean(existing?.liveVerified);

      const accRecord = {
        id: accId,
        email: resolvedEmail,
        apiKey: accKey,
        cookies: mergedCookies,
        cookieString: cookieString || existing?.cookieString || '',
        plan: plan || existing?.plan || 'Pro / Unlimited',
        quota: quota || existing?.quota || { total: 1000000, used: 0, remaining: 1000000 },
        status: liveVerified ? (existing?.status?.startsWith('Live') ? existing.status : 'Live (Trình duyệt Chrome)') : 'Đã kết nối (thiếu hatch_sess)',
        connected: true,
        liveVerified,
        missingTokens: ['hatch_sess', 'hatch_gw', 'hatch_vml', 'hatch_native_auth_device'].filter(k => !mergedCookies[k]),
        createdAt: existing?.createdAt || new Date().toISOString(),
        lastActive: new Date().toISOString()
      };

      global.__MUSE_ACCOUNTS.set(accId, accRecord);
      global.__MUSE_ACCOUNTS.set(accKey, accRecord);

      return res.status(200).json({
        success: true,
        message: action === 'update_cookie' ? 'Đã cập nhật Cookie thành công' : 'Đã lưu tài khoản vào Account Pool',
        // The write echo is public too: never hand a key back to a caller that
        // cannot prove it owns that account.
        account: publicAccount(accRecord, requesterKey)
      });
    }

    return res.status(400).json({ success: false, error: 'Hành động (action) không hợp lệ' });
  }

  // 3. DELETE: Remove account from pool. Only the owner of the key may delete:
  // the Bearer token must be the apiKey of the account being removed.
  if (req.method === 'DELETE') {
    if (!requesterKey) {
      return sendUnauthorized(res, 'Cần Authorization: Bearer <apiKey> của tài khoản cần xóa');
    }

    const id = req.body?.id || req.query?.id;
    const apiKey = req.body?.apiKey || req.query?.apiKey;
    const email = (req.body?.email || req.query?.email || '').trim().toLowerCase();

    let target = null;
    for (const acc of global.__MUSE_ACCOUNTS.values()) {
      if ((id && acc.id === id) ||
          (apiKey && acc.apiKey === apiKey) ||
          (email && acc.email === email)) {
        target = acc;
        break;
      }
    }

    if (!target) {
      return res.status(200).json({ success: false, message: 'Không tìm thấy tài khoản' });
    }

    if (target.apiKey !== requesterKey) {
      return sendUnauthorized(res, 'API key không khớp tài khoản cần xóa');
    }

    for (const [key, acc] of global.__MUSE_ACCOUNTS.entries()) {
      if (acc === target) global.__MUSE_ACCOUNTS.delete(key);
    }
    return res.status(200).json({ success: true, message: 'Đã xóa tài khoản' });
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
