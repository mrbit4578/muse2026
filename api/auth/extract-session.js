// API Handler: Register a Muse account from the cookies of a real browser tab
// (DevTools / bookmarklet / Chrome extension) and issue a deterministic API key.
const crypto = require('crypto');
const rateLimit = require('../lib/rate-limit');

if (!global.__MUSE_ACCOUNTS) {
  global.__MUSE_ACCOUNTS = new Map();
}

const HATCH_KEYS = ['hatch_sess', 'hatch_gw', 'hatch_vml', 'hatch_native_auth_device'];

function parseCookieString(str) {
  const result = {};
  if (!str || typeof str !== 'string') return result;

  for (const pair of str.split(';')) {
    const idx = pair.indexOf('=');
    if (idx > 0) {
      const k = pair.substring(0, idx).trim();
      const v = pair.substring(idx + 1).trim();
      if (k) result[k] = v;
    }
  }
  return result;
}

function deterministicIdentity(email) {
  const emailHash = crypto.createHash('sha256').update('muse_deterministic_salt_v2_' + email).digest('hex').slice(0, 36);
  return { apiKey: 'sk-muse-' + emailHash, id: 'acc_' + emailHash.slice(0, 10) };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-muse-token, x-account-id');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, code: 'METHOD_NOT_ALLOWED', error: 'Chỉ hỗ trợ POST.' });
  }

  // 10 registrations per IP per minute by default
  // (MUSE_RATE_LIMIT_EXTRACT_PER_MIN); rejected requests write nothing.
  if (!rateLimit.enforce(req, res, 'extract')) {
    return;
  }

  try {
    const {
      cookieString,
      cookies,
      email,
      meta_user,
      quota,
      plan,
      vm_state
    } = req.body || {};

    const parsedCookies = (cookies && typeof cookies === 'object' && !Array.isArray(cookies))
      ? { ...cookies }
      : parseCookieString(cookieString);

    const usable = Object.keys(parsedCookies).filter(k => String(parsedCookies[k] || '').trim() !== '');
    if (usable.length === 0) {
      return res.status(400).json({
        success: false,
        code: 'NO_COOKIES',
        error: 'Không nhận được cookie phiên Muse nào. Trang đang chạy mã không phải tab muse.ai đã đăng nhập, hoặc cookie phiên là HttpOnly nên JavaScript không đọc được.',
        hint: 'Mở https://muse.ai, đăng nhập, rồi dùng DevTools → Application → Cookies để sao chép (cách này thấy cả cookie HttpOnly) và dán vào ô "Dán Cookie / Session".'
      });
    }

    const missingTokens = HATCH_KEYS.filter(k => !parsedCookies[k]);
    // Never invent session tokens: a key backed by a fake session would look "Live"
    // while every upstream call with it is guaranteed to fail.
    const liveVerified = Boolean(parsedCookies.hatch_sess);

    let derivedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (meta_user && meta_user.identifier) {
      derivedEmail = `meta_${meta_user.identifier}@muse.ai`;
    }
    if (!derivedEmail) {
      derivedEmail = 'user@muse.ai';
    }

    const { apiKey: deterministicKey, id: deterministicId } = deterministicIdentity(derivedEmail);
    const isMeta = derivedEmail.startsWith('meta_');

    let existing = null;
    for (const acc of global.__MUSE_ACCOUNTS.values()) {
      if (acc.email && acc.email.toLowerCase() === derivedEmail) {
        existing = acc;
        break;
      }
    }

    const apiKey = isMeta ? deterministicKey : (existing?.apiKey || req.body?.apiKey || deterministicKey);
    const accountId = isMeta ? deterministicId : (existing?.id || req.body?.id || deterministicId);

    const accountRecord = {
      id: accountId,
      email: derivedEmail,
      apiKey,
      cookies: parsedCookies,
      cookieString: cookieString || Object.entries(parsedCookies).map(([k, v]) => `${k}=${v}`).join('; '),
      status: liveVerified ? 'Live (Trình duyệt Chrome)' : 'Đã kết nối (thiếu hatch_sess)',
      plan: plan || existing?.plan || 'Pro / Unlimited',
      vmState: vm_state || existing?.vmState || 'RUNNING',
      quota: quota || existing?.quota || { total: 1000000, used: 0, remaining: 1000000 },
      models: ['muse-spark-1.1', 'muse-chat-v2', 'muse-omni-flash', 'gpt-4o-muse'],
      createdAt: existing?.createdAt || new Date().toISOString(),
      lastActive: new Date().toISOString(),
      lastChecked: new Date().toISOString(),
      connected: true,
      liveVerified,
      missingTokens,
      tokensSource: cookies && typeof cookies === 'object' ? 'browser-extension' : 'cookie-string',
      meta_user: meta_user || null
    };

    global.__MUSE_ACCOUNTS.set(apiKey, accountRecord);
    global.__MUSE_ACCOUNTS.set(accountId, accountRecord);
    global.__MUSE_ACCOUNTS.set(derivedEmail, accountRecord);

    const host = req.headers.host || 'localhost:3000';
    const isLocalHost = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
    const forwardedProto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const proto = forwardedProto || (isLocalHost ? 'http' : 'https');

    return res.status(200).json({
      success: true,
      code: 'OK',
      message: liveVerified
        ? 'Đã kết nối tài khoản Muse và cấp API key.'
        : 'Đã cấp API key, nhưng chưa thấy cookie hatch_sess nên phiên chưa được xác thực với muse.ai.',
      warning: liveVerified
        ? null
        : 'Thiếu hatch_sess — hãy sao chép cookie từ DevTools → Application → Cookies (thấy cả cookie HttpOnly) rồi kết nối lại để có phiên Live.',
      apiKey,
      accountId,
      liveVerified,
      connected: true,
      missingTokens,
      baseUrl: `${proto}://${host}/v1`,
      account: {
        id: accountRecord.id,
        email: accountRecord.email,
        plan: accountRecord.plan,
        quota: accountRecord.quota,
        vmState: accountRecord.vmState,
        status: accountRecord.status,
        connected: true,
        liveVerified,
        missingTokens,
        matchedTokens: HATCH_KEYS.filter(k => parsedCookies[k])
      },
      tokens: {
        hatch_sess: parsedCookies.hatch_sess || null,
        hatch_gw: parsedCookies.hatch_gw || null,
        hatch_vml: parsedCookies.hatch_vml || null,
        hatch_native_auth_device: parsedCookies.hatch_native_auth_device || null
      }
    });
  } catch (error) {
    console.error('[extract-session] failed:', error.message);
    return res.status(500).json({
      success: false,
      code: 'EXTRACT_FAILED',
      error: `Lỗi bóc tách session: ${error.message}`
    });
  }
};
