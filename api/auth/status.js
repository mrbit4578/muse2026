// API Handler: Check Auth Status & Quota
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-muse-token, x-account-id');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const authHeader = req.headers.authorization || '';
  const apiKey = authHeader.replace(/^Bearer\s+/i, '').trim() || req.headers['x-muse-token'] || req.query?.apiKey;

  if (!global.__MUSE_ACCOUNTS) {
    global.__MUSE_ACCOUNTS = new Map();
  }

  const serverTime = new Date().toISOString();
  const distinctAccounts = new Set(
    Array.from(global.__MUSE_ACCOUNTS.values()).map(acc => (acc.email || acc.id || '').toLowerCase())
  );

  // A key that was supplied must resolve to that exact account. Falling back to
  // "some other account" here would answer for a key the caller does not own.
  if (apiKey) {
    const account = global.__MUSE_ACCOUNTS.get(apiKey);
    if (!account) {
      return res.status(401).json({
        authenticated: false,
        keyValid: false,
        code: 'INVALID_KEY',
        error: 'API key không tồn tại trên máy chủ này. Hãy kết nối lại tài khoản để đăng ký key (account pool trên serverless có thể đã khởi động lại).',
        serverTime,
        accountsCount: distinctAccounts.size
      });
    }

    return res.status(200).json({
      authenticated: true,
      keyValid: true,
      email: account.email,
      plan: account.plan,
      status: account.status,
      connected: account.connected !== false,
      liveVerified: Boolean(account.liveVerified),
      quota: account.quota,
      models: account.models,
      serverTime,
      accountsCount: distinctAccounts.size,
      lastActive: account.lastActive
    });
  }

  const account = global.__MUSE_ACCOUNTS.size > 0 ? global.__MUSE_ACCOUNTS.values().next().value : null;

  if (!account) {
    return res.status(200).json({
      authenticated: false,
      keyValid: false,
      message: 'Chưa có tài khoản Muse nào được kích hoạt. Hãy kết nối để bắt đầu.',
      serverTime,
      accountsCount: 0
    });
  }

  return res.status(200).json({
    authenticated: true,
    keyValid: null,
    keyProvided: false,
    email: account.email,
    plan: account.plan,
    status: account.status,
    connected: account.connected !== false,
    liveVerified: Boolean(account.liveVerified),
    quota: account.quota,
    models: account.models,
    serverTime,
    accountsCount: distinctAccounts.size,
    lastActive: account.lastActive
  });
};
