// API Muse 2026 - Frontend Client Application
const MUSE_TAB_ORIGINS = ['https://muse.ai', 'https://www.muse.ai'];

// Router API base injected by /config.js from NEXT_PUBLIC_ROUTER_URL (or ROUTER_URL).
// Empty string keeps the current behaviour: calls go to the same origin.
const ROUTER_BASE = String(window.MUSE_ROUTER_URL || '').replace(/\/+$/, '');

// Absolute upstream URLs (scene images) pass through unchanged.
function apiUrl(path) {
  if (/^https?:\/\//i.test(path)) return path;
  return ROUTER_BASE + path;
}

function routerOrigin() {
  return ROUTER_BASE || window.location.origin;
}

// All same-origin API calls in the dashboard go through the configured router.
const nativeFetch = window.fetch.bind(window);
window.fetch = function (input, init) {
  if (typeof input === 'string' && input.startsWith('/api/') && !/^\/api\/team\/board(?:\?|$)/.test(input)) {
    input = apiUrl(input);
  }
  return nativeFetch(input, init);
};

let currentApiKey = localStorage.getItem('muse_api_key') || '';
let currentBaseUrl = routerOrigin() + '/v1';
let chatHistory = [];
let isGenerating = false;

document.addEventListener('DOMContentLoaded', () => {
  // Check for URL query params: ?activated_key=sk-muse-...
  const urlParams = new URLSearchParams(window.location.search);
  const activatedKey = urlParams.get('activated_key');
  if (activatedKey && activatedKey.startsWith('sk-muse-')) {
    syncActiveApiKeyEverywhere(activatedKey);
    const source = urlParams.get('from');
    if (source === 'android') {
      showNotice('🎉 Đã kết nối thành công tài khoản Muse AI trên điện thoại Android!', 'success');
      if (navigator.vibrate) {
        try { navigator.vibrate([80, 40, 80]); } catch(_) {}
      }
    } else if (source === 'qr_sync') {
      showNotice('📱 Đã đồng bộ tài khoản Muse AI qua mã QR thành công!', 'success');
    } else {
      showNotice('🎉 Đã tự động kích hoạt API Key từ phiên Muse AI!', 'success');
    }
    window.history.replaceState({}, document.title, window.location.pathname);
  }

  // Detect Android device
  const isAndroid = /Android/i.test(navigator.userAgent);
  if (isAndroid) {
    const bannerText = document.getElementById('chromeStatusText');
    if (bannerText && !bannerText.textContent.includes('Live')) {
      bannerText.textContent = '📱 Đang dùng Chrome Android';
    }
  }

  initTabs();
  initAuthModeToggles();
  initForms();
  initPlayground();
  checkGatewayStatus();
  loadStoredSession();
  loadAccountsList();
  updateContextHealthMonitor();
  updateDecodingLabels();
  initChromeAutoConnector();
  applyActivatedKeyFromUrl();
});

// A key handed over via ?activated_key= (console snippet, bookmarklet, Android)
// is stored locally, verified with the server, then removed from the URL.
async function applyActivatedKeyFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const incoming = params.get('activated_key');
  if (!incoming) return;

  let confirmed = false;
  let record = null;
  try {
    const res = await fetch('/api/auth/status', { headers: { Authorization: 'Bearer ' + incoming } });
    const data = await res.json();
    confirmed = Boolean(data.authenticated && data.keyValid);
    record = {
      id: data.id || data.email || incoming,
      email: data.email || 'user@muse.ai',
      apiKey: incoming,
      plan: data.plan || 'Pro / Unlimited',
      quota: data.quota || { total: 1000000, used: 0, remaining: 1000000 },
      status: data.status || (confirmed ? 'Live (Trình duyệt Chrome)' : 'Chưa xác nhận'),
      connected: true,
      liveVerified: Boolean(data.liveVerified),
      lastChecked: new Date().toISOString()
    };
  } catch (err) {
    console.error('[activated_key]', err);
    record = {
      id: incoming,
      email: 'user@muse.ai',
      apiKey: incoming,
      plan: 'Pro / Unlimited',
      status: 'Chưa xác nhận',
      connected: true,
      liveVerified: false,
      lastChecked: new Date().toISOString()
    };
  }

  currentApiKey = incoming;
  localStorage.setItem('muse_api_key', incoming);
  const pool = getLocalAccounts().filter(a => a.apiKey !== incoming);
  pool.unshift(record);
  saveLocalAccounts(pool);
  syncActiveApiKeyEverywhere(incoming, record);

  showNotice(
    confirmed
      ? 'Đã kích hoạt API key từ liên kết.'
      : 'Đã lưu API key từ liên kết. Máy chủ chưa xác nhận key này (có thể do serverless vừa khởi động lại) — nếu gặp lỗi, hãy kết nối lại.',
    confirmed ? 'success' : 'info'
  );
  loadAccountsList();

  params.delete('activated_key');
  params.delete('from');
  const qs = params.toString();
  history.replaceState({}, '', window.location.pathname + (qs ? '?' + qs : '') + window.location.hash);
}

// 1. Tab Navigation
function initTabs() {
  const tabLinks = document.querySelectorAll('.tab-link');
  tabLinks.forEach(link => {
    link.addEventListener('click', () => {
      const targetId = link.getAttribute('data-tab');
      switchTab(targetId);
    });
  });
}

function switchTab(tabId) {
  document.querySelectorAll('.tab-link').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tabId);
  });
  document.querySelectorAll('.tab-pane').forEach(pane => {
    pane.classList.toggle('active', pane.id === tabId);
  });

  if (tabId === 'tab-accounts') {
    loadAccountsList();
  }
  if (tabId === 'tab-team' && typeof loadTeamBoard === 'function') {
    loadTeamBoard();
  }
  if (tabId === 'tab-drama') {
    const dramaKeyEl = document.getElementById('dramaBoundApiKey');
    if (dramaKeyEl && currentApiKey) {
      dramaKeyEl.textContent = `${currentApiKey.slice(0, 14)}...`;
      dramaKeyEl.title = currentApiKey;
    }
  }
}

let teamToken = '';
let teamAuthenticated = false;
let teamActor = '';
let teamState;
let teamBusy = false;

async function loadTeamBoard(action, fields = {}) {
  const container = document.getElementById('teamBoardContainer');
  if (!container || teamBusy) return;
  const actions = document.getElementById('teamActions');
  const identity = document.getElementById('teamIdentity');
  const feedback = document.getElementById('teamFeedback');
  const headers = teamToken ? { Authorization: 'Bearer ' + teamToken } : {};
  teamBusy = true;
  actions.disabled = true;
  feedback.textContent = '';
  feedback.dataset.error = 'false';
  try {
    if (action) {
      const { agentId, readId, version } = teamState;
      const tasks = Object.values(teamState.tasksByStatus).flat();
      if (action === 'ack') {
        fields.event = 'board_ack';
        fields.taskIds = tasks.map(task => task.id);
      }
      const res = await fetch('/api/team/board', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...fields, action, agentId, readId, expectedRevision: version }),
      });
      const data = await res.json();
      if (res.status === 409) throw new Error('Xung đột phiên bản hoặc phiên đọc. Làm mới bảng và kiểm tra lại trước khi gửi.');
      if (!res.ok) {
        if (res.status === 400 || res.status === 403) {
          feedback.dataset.error = 'true';
          feedback.textContent = data.error;
          return;
        }
        throw new Error(data.error);
      }
      feedback.textContent = 'Đã ghi nhận ' + action + ' · v' + data.version;
      if (action === 'heartbeat') {
        teamState.agents.find(agent => agent.id === agentId).heartbeat = data.result;
        container.innerHTML = renderTeamBoardHtml(teamState);
      }
      if (action === 'ack') {
        const member = teamState.agents.find(agent => agent.id === agentId);
        member.ack = { acked: true, version, taskIds: fields.taskIds };
        for (const task of tasks) {
          if (!task.ackCoverage.includes(agentId)) task.ackCoverage.push(agentId);
        }
        container.innerHTML = renderTeamBoardHtml(teamState);
      }
      if (data.version === version) return;
    }
    const res = await fetch('/api/team/board', { headers, cache: 'no-store' });
    teamState = await res.json();
    container.innerHTML = renderTeamBoardHtml(teamState);
    const selector = document.getElementById('teamTask');
    const selected = selector.value;
    const tasks = Object.values(teamState.tasksByStatus || {}).flat();
    selector.replaceChildren(...tasks.map(task => new Option(task.id + ' · ' + task.title, task.id)));
    if (tasks.some(task => task.id === selected)) selector.value = selected;
    identity.textContent = teamAuthenticated && teamActor
      ? teamActor + ' · v' + (teamState.board?.version ?? teamState.version ?? '?')
      : (teamState.agentId ? teamState.agentId + ' · v' + teamState.version : 'Chưa xác thực');
  } catch (err) {
    teamState = null;
    identity.textContent = 'Cần làm mới bảng';
    feedback.dataset.error = 'true';
    feedback.textContent = err.message;
    container.innerHTML = '';
  } finally {
    actions.disabled = !(teamAuthenticated || teamState?.readId) || Boolean(teamState?.blocked);
    teamBusy = false;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const btn = document.getElementById('btnRefreshTeamBoard');
  if (!btn) return;
  btn.addEventListener('click', () => loadTeamBoard());
  document.getElementById('teamLogin').addEventListener('submit', async event => {
    event.preventDefault();
    if (teamBusy) return;
    const input = document.getElementById('teamToken');
    const feedback = document.getElementById('teamFeedback');
    const identity = document.getElementById('teamIdentity');
    const actions = document.getElementById('teamActions');
    const candidate = input.value.trim();
    if (!candidate) {
      teamToken = '';
      teamAuthenticated = false;
      teamActor = '';
      if (feedback) { feedback.dataset.error = 'true'; feedback.textContent = 'Vui lòng nhập khóa thành viên.'; }
      if (actions) actions.disabled = true;
      return;
    }
    teamBusy = true;
    try {
      const gRes = await fetch('/api/team/board', { cache: 'no-store' });
      const gData = await gRes.json();
      const expectedRevision = gData.board?.version ?? gData.version;
      const pRes = await fetch('/api/team/board', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + candidate },
        body: JSON.stringify({ action: 'heartbeat', expectedRevision }),
      });
      const pData = await pRes.json().catch(() => ({}));
      if (!pRes.ok || !pData.ok) {
        teamToken = '';
        teamAuthenticated = false;
        teamActor = '';
        if (identity) identity.textContent = 'Chưa xác thực';
        if (feedback) {
          feedback.dataset.error = 'true';
          feedback.textContent = pRes.status === 401 ? 'Khóa không hợp lệ (401).' : (pData.error || 'Lỗi xác thực.');
        }
        if (actions) actions.disabled = true;
        return;
      }
      teamToken = candidate;
      teamAuthenticated = true;
      teamActor = pData.actor || '';
      input.value = '';
      if (feedback) {
        feedback.dataset.error = 'false';
        feedback.textContent = 'Đã kết nối: ' + (teamActor || 'member') + ' · v' + pData.version;
      }
    } catch (err) {
      teamToken = '';
      teamAuthenticated = false;
      teamActor = '';
      if (feedback) { feedback.dataset.error = 'true'; feedback.textContent = 'Lỗi kết nối: ' + err.message; }
      if (actions) actions.disabled = true;
      return;
    } finally {
      teamBusy = false;
    }
    loadTeamBoard();
  });
  document.getElementById('teamLogout').addEventListener('click', () => {
    if (teamBusy) return;
    teamToken = '';
    teamAuthenticated = false;
    teamActor = '';
    loadTeamBoard();
  });
  document.getElementById('teamActions').addEventListener('submit', event => {
    event.preventDefault();
    const form = event.target;
    const fields = Object.fromEntries(new FormData(form));
    if (!['ack', 'heartbeat', 'createTask', 'renewLeases'].includes(form.dataset.action)) {
      fields.taskId = document.getElementById('teamTask').value;
    }
    if (fields.scope) fields.scope = fields.scope.trim().split(/\r?\n/);
    loadTeamBoard(form.dataset.action, fields);
  });
});

function initAuthModeToggles() {
  const btnCreds = document.getElementById('btnModeCreds');
  const btnCookie = document.getElementById('btnModeCookie');
  const formCreds = document.getElementById('formCredentials');
  const formCookie = document.getElementById('formCookie');

  btnCreds.addEventListener('click', () => {
    btnCreds.classList.add('active');
    btnCookie.classList.remove('active');
    formCreds.style.display = 'block';
    formCookie.style.display = 'none';
  });

  btnCookie.addEventListener('click', () => {
    btnCookie.classList.add('active');
    btnCreds.classList.remove('active');
    formCookie.style.display = 'block';
    formCreds.style.display = 'none';
  });
}

// 3. Forms Handling (Auto Login & Cookie Extract)
function initForms() {
  const formCreds = document.getElementById('formCredentials');
  const formCookie = document.getElementById('formCookie');

  formCreds.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('inputEmail').value.trim();
    const password = document.getElementById('inputPassword').value;
    const btn = document.getElementById('btnSubmitLogin');

    setButtonLoading(btn, true);
    showNotice('', '');

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await res.json();

      if (data.success) {
        handleAuthSuccess(data);
        showNotice(data.message, 'success');
      } else {
        showNotice(data.error || 'Đăng nhập không thành công', 'error');
      }
    } catch (err) {
      showNotice(`Lỗi kết nối máy chủ: ${err.message}`, 'error');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  formCookie.addEventListener('submit', async (e) => {
    e.preventDefault();
    const cookieString = document.getElementById('inputCookieStr').value.trim();
    const emailInput = document.getElementById('inputCookieEmail');
    const accountEmail = emailInput ? emailInput.value.trim() : '';
    const btn = document.getElementById('btnSubmitCookie');

    if (!cookieString) {
      showNotice('Vui lòng dán chuỗi Cookie từ trình duyệt (hatch_sess=...).', 'error');
      return;
    }

    setButtonLoading(btn, true);
    showNotice('', '');

    try {
      const res = await fetch('/api/auth/extract-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookieString, email: accountEmail || undefined })
      });
      const data = await res.json();

      if (data.success) {
        handleAuthSuccess(data);
        showNotice(data.warning || data.message || 'Đã kết nối và cấp API key.', data.warning ? 'info' : 'success');
      } else {
        showNotice([data.error, data.hint].filter(Boolean).join(' ') || 'Trích xuất token thất bại', 'error');
      }
    } catch (err) {
      console.error('[Cookie connect]', err);
      showNotice('Không gọi được máy chủ (Failed to fetch). Kiểm tra mạng rồi thử lại.', 'error');
    } finally {
      setButtonLoading(btn, false);
    }
  });
}

function handleAuthSuccess(data) {
  currentApiKey = data.apiKey;
  localStorage.setItem('muse_api_key', currentApiKey);
  localStorage.setItem('muse_session_data', JSON.stringify(data));

  // Save to persistent local pool and sync to backend
  saveAccountToLocalPool({
    id: data.account?.id || 'acc_' + Math.random().toString(36).substring(2, 9),
    email: data.account?.email || (data.email || 'user@muse.ai'),
    apiKey: data.apiKey,
    cookies: data.tokens || {},
    cookieString: data.cookieString || '',
    plan: data.account?.plan || 'Pro / Unlimited',
    quota: data.account?.quota || { total: 1000000, used: 0, remaining: 1000000 },
    status: data.account?.status || (data.liveVerified ? 'Live (Trình duyệt Chrome)' : 'Đã kết nối (chưa xác thực)'),
    liveVerified: Boolean(data.liveVerified),
    connected: true,
    missingTokens: data.missingTokens || [],
    lastChecked: new Date().toISOString()
  });

  if (data.warning) {
    showNotice(data.warning, 'info');
  }

  updateDashboardWithSession(data);
  loadAccountsList();
}

function updateDashboardWithSession(data) {
  const displayKey = document.getElementById('displayApiKey');
  const displayBase = document.getElementById('displayBaseUrl');
  const badge = document.getElementById('badgeActiveStatus');

  displayKey.value = data.apiKey || currentApiKey;
  displayBase.value = currentBaseUrl;

  const dramaKeyEl = document.getElementById('dramaBoundApiKey');
  if (dramaKeyEl && data.apiKey) {
    dramaKeyEl.textContent = `${data.apiKey.slice(0, 14)}...`;
    dramaKeyEl.title = data.apiKey;
  }

  const isLive = Boolean(data.liveVerified);
  badge.className = `status-tag ${isLive ? 'active' : 'warning'}`;
  badge.textContent = isLive ? `Live (${data.account?.plan || 'Pro'})` : 'Đã kết nối (chưa xác thực)';

  // Tokens
  if (data.tokens) {
    document.getElementById('valHatchSess').textContent = data.tokens.hatch_sess || '-';
    document.getElementById('valHatchGw').textContent = data.tokens.hatch_gw || '-';
    document.getElementById('valHatchVml').textContent = data.tokens.hatch_vml || '-';
    document.getElementById('valHatchDevice').textContent = data.tokens.hatch_native_auth_device || '-';
  }

  // Integration code blocks
  updateIntegrationCodes(data.apiKey || currentApiKey);

  // Quota
  if (data.account && data.account.quota) {
    const q = data.account.quota;
    document.getElementById('quotaNumbers').textContent = `${q.remaining.toLocaleString()} / ${q.total.toLocaleString()} tokens`;
    const pct = Math.min(100, Math.round((q.used / q.total) * 100));
    document.getElementById('quotaFill').style.width = `${pct}%`;
  }
}

function updateIntegrationCodes(key) {
  const k = key || currentApiKey || 'sk-muse-your-api-key';
  const url = currentBaseUrl;

  const setEl = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };

  setEl('codeNextChatUrl', url);
  setEl('codeNextChatKey', k);
  setEl('codeLobeUrl', url);
  setEl('codeLobeKey', k);
  setEl('codeCherryUrl', url);
  setEl('codeCherryKey', k);
}

function loadStoredSession() {
  const raw = localStorage.getItem('muse_session_data');
  if (raw) {
    try {
      const data = JSON.parse(raw);
      updateDashboardWithSession(data);
    } catch {
      localStorage.removeItem('muse_session_data');
    }
  } else {
    updateIntegrationCodes();
    document.getElementById('displayBaseUrl').value = currentBaseUrl;
  }
}

// 4. Status & Metric Checking
async function checkGatewayStatus() {
  const statusLabel = document.getElementById('gwStatus');
  try {
    const res = await fetch('/api/proxy-check');
    if (res.ok) {
      const data = await res.json();
      statusLabel.textContent = `Online (${data.latencyMs}ms)`;
    } else {
      statusLabel.textContent = 'Degraded';
    }
  } catch {
    statusLabel.textContent = 'Standby (Local)';
  }
}

// 5. Account Pool Management & Live Verification
function getLocalAccounts() {
  try {
    const raw = localStorage.getItem('muse_account_pool');
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    // Deduplicate on read
    const map = new Map();
    for (const a of parsed) {
      const k = (a.email ? a.email.toLowerCase().trim() : (a.apiKey || a.id || ''));
      if (k && !map.has(k)) map.set(k, a);
    }
    return Array.from(map.values());
  } catch {
    return [];
  }
}

function saveLocalAccounts(list) {
  try {
    const map = new Map();
    for (const a of (list || [])) {
      const k = (a.email ? a.email.toLowerCase().trim() : (a.apiKey || a.id || ''));
      if (k && !map.has(k)) map.set(k, a);
    }
    localStorage.setItem('muse_account_pool', JSON.stringify(Array.from(map.values())));
  } catch (e) {
    console.warn('Cannot save account pool to localStorage:', e);
  }
}

function saveAccountToLocalPool(acc) {
  const list = getLocalAccounts();
  const cleanEmail = (acc.email || '').toLowerCase().trim();
  const existingIdx = list.findIndex(a => 
    (cleanEmail && a.email && a.email.toLowerCase().trim() === cleanEmail) ||
    (acc.id && a.id === acc.id) ||
    (acc.apiKey && a.apiKey === acc.apiKey)
  );

  if (existingIdx >= 0) {
    list[existingIdx] = { ...list[existingIdx], ...acc };
  } else {
    list.push(acc);
  }
  saveLocalAccounts(list);

  // Sync to serverless backend (owner-only: send the account's own key)
  if (acc.apiKey) {
    fetch('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${acc.apiKey}` },
      body: JSON.stringify({ action: 'sync', ...acc })
    }).catch(() => {});
  }
}

function formatLastChecked(iso) {
  if (!iso) return '<span style="color:var(--text-muted); font-size:11px;">Chưa kiểm tra</span>';
  try {
    const d = new Date(iso);
    const timeStr = d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    return `<span style="font-size:11px; color:#94a3b8;">${timeStr}</span>`;
  } catch {
    return `<span style="font-size:11px;">${iso}</span>`;
  }
}

function renderAccountStatusBadge(acc) {
  if (acc.isLive === true) {
    const ping = acc.latencyMs ? ` (${acc.latencyMs}ms)` : '';
    return `<span class="status-tag live"><span class="dot live"></span> Live${ping}</span>`;
  }
  if (acc.status && (acc.status.includes('Live') || acc.status.includes('Sẵn sàng'))) {
    const msMatch = acc.status.match(/\((\d+ms)\)/);
    const ms = msMatch ? ` (${msMatch[1]})` : (acc.latencyMs ? ` (${acc.latencyMs}ms)` : '');
    return `<span class="status-tag live"><span class="dot live"></span> Live${ms}</span>`;
  }
  if (acc.status && acc.status.includes('Chưa có Cookie')) {
    return `<span class="status-tag warning" style="background:rgba(245, 158, 11, 0.2); color:#fbbf24; border:1px solid rgba(245, 158, 11, 0.4);">⚠️ Chưa có Cookie</span>`;
  }
  if (acc.status && (acc.status.includes('Hết hạn') || acc.status.includes('401') || acc.isLive === false)) {
    return `<span class="status-tag error">🔴 ${acc.status || 'Hết hạn Cookie (401)'}</span>`;
  }
  if (acc.status && acc.status.includes('Chặn IP')) {
    return `<span class="status-tag warning">🛡️ Chặn IP / WAF</span>`;
  }
  if (acc.status && acc.status.includes('Standby')) {
    return `<span class="status-tag warning">🟡 Standby</span>`;
  }
  return `<span class="status-tag warning"><span class="dot live" style="background:#f59e0b;"></span> ${acc.status || 'Chưa kiểm tra'}</span>`;
}

async function loadAccountsList() {
  const tbody = document.getElementById('accountsTableBody');
  const countLabel = document.getElementById('accCount');
  const totalAccEl = document.getElementById('totalAccCount');
  const liveAccEl = document.getElementById('liveAccCount');

  // GET /api/accounts only returns masked data unless we prove we own a key:
  // send the active key so its own row comes back in full.
  const isMaskedEmail = (e) => typeof e === 'string' && e.includes('***');
  const getDedupeKey = (a) => (a.id || a.apiKey || a.email || '').toString().toLowerCase().trim();

  let serverAccounts = [];
  try {
    const fetchPool = (withAuth) => fetch('/api/accounts', withAuth && currentApiKey
      ? { headers: { Authorization: `Bearer ${currentApiKey}` } }
      : undefined);
    let res = await fetchPool(true);
    if (res.status === 401) res = await fetchPool(false); // key cũ/không hợp lệ: vẫn xem được bản che
    if (res.ok) {
      const data = await res.json();
      if (data.success && Array.isArray(data.accounts)) {
        serverAccounts = data.accounts;
      }
    }
  } catch (e) {
    console.warn('Cannot load accounts from backend:', e);
  }

  // Merge with localStorage accounts with strict deduplication. A masked
  // server record must never overwrite the full email/key we already hold.
  const localList = getLocalAccounts();
  const mergedMap = new Map();

  for (const acc of localList) {
    const key = getDedupeKey(acc);
    if (key) mergedMap.set(key, acc);
  }

  for (const acc of serverAccounts) {
    let matchKey = '';
    for (const [k, v] of mergedMap) {
      if ((acc.id && v.id === acc.id) ||
          (acc.apiKey && v.apiKey === acc.apiKey) ||
          (!isMaskedEmail(acc.email) && acc.email && v.email && String(v.email).toLowerCase().trim() === String(acc.email).toLowerCase().trim())) {
        matchKey = k;
        break;
      }
    }
    const prev = matchKey ? mergedMap.get(matchKey) : {};
    const merged = { ...prev, ...acc };
    if (isMaskedEmail(acc.email) && prev.email) merged.email = prev.email;
    if (!acc.apiKey && prev.apiKey) merged.apiKey = prev.apiKey;
    const key = matchKey || getDedupeKey(merged);
    if (key) mergedMap.set(key, merged);
  }

  const allAccounts = Array.from(mergedMap.values());
  saveLocalAccounts(allAccounts); // Prune duplicates from localStorage

  // Auto-activate live account (prefer live meta_* from Chrome session)
  const liveMetaAcc = allAccounts.find(a => (a.isLive || a.email?.startsWith('meta_') || (a.status && a.status.includes('Live'))));
  const activeAcc = (liveMetaAcc && (liveMetaAcc.isLive || liveMetaAcc.email?.startsWith('meta_'))) 
    ? liveMetaAcc 
    : (allAccounts.find(a => a.apiKey === currentApiKey) || liveMetaAcc || allAccounts[0]);

  if (activeAcc && activeAcc.apiKey) {
    syncActiveApiKeyEverywhere(activeAcc.apiKey, activeAcc);
  }

  // Background sync any missing accounts to serverless backend
  if (serverAccounts.length < allAccounts.length) {
    for (const acc of allAccounts) {
      if (isMaskedEmail(acc.email) || !acc.apiKey) continue; // never push a masked placeholder back to the pool
      const k = getDedupeKey(acc);
      if (!serverAccounts.some(s => getDedupeKey(s) === k || (s.id && s.id === acc.id))) {
        fetch('/api/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(acc.apiKey ? { Authorization: `Bearer ${acc.apiKey}` } : {}) },
          body: JSON.stringify({ action: 'sync', ...acc })
        }).catch(() => {});
      }
    }
  }

  // Connected = has a usable key or at least a masked entry from the pool;
  // Live = session tokens were found and checked.
  const liveCount = allAccounts.filter(a => a.liveVerified === true || a.isLive === true || (a.status && a.status.includes('Live'))).length;
  const connectedCount = allAccounts.filter(a => a.connected !== false && Boolean(a.apiKey || a.apiKeyPreview)).length;
  if (countLabel) countLabel.textContent = connectedCount;
  if (totalAccEl) totalAccEl.textContent = allAccounts.length;
  if (liveAccEl) liveAccEl.textContent = liveCount;

  if (allAccounts.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-center" style="padding: 28px; color: var(--text-muted);">Chưa có tài khoản nào trong pool. Đăng nhập hoặc trích xuất Cookie ở Tab 1 để thêm vào hệ thống.</td></tr>`;
    return;
  }

  tbody.innerHTML = allAccounts.map(acc => {
    const isActive = (acc.apiKey && acc.apiKey === currentApiKey);
    const apiKeyPreview = acc.apiKeyPreview || (acc.apiKey ? `${acc.apiKey.slice(0, 10)}...${acc.apiKey.slice(-4)}` : 'Chưa có key');
    const remainingQuota = acc.quota ? Number(acc.quota.remaining).toLocaleString() : '1,000,000';
    const statusHtml = renderAccountStatusBadge(acc);
    const lastCheckedHtml = formatLastChecked(acc.lastChecked);
    const rowStyle = isActive ? 'background: rgba(16, 185, 129, 0.08); outline: 1px solid rgba(16, 185, 129, 0.35);' : '';

    return `
      <tr id="acc-row-${acc.id}" style="${rowStyle}">
        <td>
          <div style="display: flex; align-items: center; gap: 8px;">
            <strong>${acc.email}</strong>
            ${isActive ? '<span style="font-size: 10px; background: #10b981; color: #fff; padding: 2px 6px; border-radius: 4px; font-weight: 700;">ĐANG DÙNG</span>' : ''}
          </div>
        </td>
        <td><span class="status-tag active">${acc.plan || 'Pro'}</span></td>
        <td><code class="inline-code" title="${acc.apiKey || acc.apiKeyPreview || ''}" style="${isActive ? 'color: #10b981; font-weight: 700;' : ''}">${apiKeyPreview}</code></td>
        <td>${remainingQuota} tokens</td>
        <td class="status-cell">${statusHtml}</td>
        <td class="last-checked-cell">${lastCheckedHtml}</td>
        <td>
          <div style="display: flex; gap: 6px; align-items: center; flex-wrap: wrap;">
            <button class="btn-check-live" onclick="checkAccountLive('${acc.id}', '${acc.apiKey || ''}')" title="Kiểm tra độ trễ và tính hợp lệ của Cookie">
              🔍 Check Live
            </button>
            <button class="btn-secondary" style="padding: 4px 8px; font-size: 11px; background: rgba(56, 189, 248, 0.15); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.3);" onclick="updateAccountCookie('${acc.id}', '${acc.email}')" title="Nhập hoặc dán Cookie mới cho tài khoản này">
              🍪 Nạp Cookie
            </button>
            ${isActive 
              ? '<span style="padding: 4px 8px; font-size: 11px; color: #10b981; font-weight: 700;">✓ Đang dùng</span>' 
              : acc.apiKey
                ? `<button class="btn-secondary" style="padding: 4px 8px; font-size: 11px;" onclick="useAccountAsActive('${acc.apiKey}')">Dùng key này</button>`
                : '<span style="padding: 4px 8px; font-size: 11px; color: var(--text-muted);" title="Key đầy đủ chỉ trả cho tài khoản đang dùng key của chính nó">🔒 Key ẩn</span>'}
            <button class="btn-secondary" style="padding: 4px 8px; font-size: 11px; color: #f87171;" onclick="deleteAccount('${acc.id}', '${acc.email}')">Xóa</button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

async function updateAccountCookie(id, email) {
  const cookieStr = prompt(`🍪 Dán chuỗi Cookie mới (từ Chrome DevTools Application/Network hoặc Extension) cho tài khoản:\n${email}`);
  if (!cookieStr || !cookieStr.trim()) return;

  const list = getLocalAccounts();
  const acc = list.find(a => (id && a.id === id) || (email && a.email && a.email.toLowerCase().trim() === email.toLowerCase().trim()));
  if (!acc || !acc.apiKey) {
    showNotice('Không có key của tài khoản này trong trình duyệt — hãy kết nối lại tài khoản để cập nhật Cookie.', 'error');
    return;
  }
  acc.cookieString = cookieStr.trim();
  acc.status = 'Đang kiểm tra...';
  saveLocalAccounts(list);

  showNotice(`Đang kiểm tra và lưu Cookie cho ${email}...`, 'info');

  try {
    const res = await fetch('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${acc.apiKey}` },
      body: JSON.stringify({
        action: 'sync',
        id: acc?.id || id,
        email: acc?.email || (String(email).includes('***') ? undefined : email),
        apiKey: acc?.apiKey,
        cookieString: cookieStr.trim()
      })
    });
    const data = await res.json();
    if (data.success) {
      showNotice(`✅ Đã lưu Cookie! Đang ping live...`, 'success');
      await checkAccountLive(acc?.id || id, acc?.apiKey);
    } else {
      showNotice(data.error || 'Lỗi cập nhật Cookie', 'error');
    }
  } catch (err) {
    showNotice(`Lỗi: ${err.message}`, 'error');
  }
}

async function checkAccountLive(id, apiKey) {
  const localList = getLocalAccounts();
  const acc = localList.find(a => (id && a.id === id) || (apiKey && a.apiKey === apiKey));

  const targetKey = acc?.apiKey || apiKey || '';
  if (!targetKey) {
    showNotice('Tài khoản này không có API key trên trình duyệt nên không thể kiểm tra (chỉ thấy bản che).', 'error');
    return;
  }

  const row = document.getElementById(`acc-row-${id}`);
  let checkBtn = null;
  if (row) {
    checkBtn = row.querySelector('.btn-check-live');
    if (checkBtn) {
      checkBtn.disabled = true;
      checkBtn.innerHTML = '⏳ Đang ping...';
    }
  }

  try {
    const res = await fetch('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${targetKey}` },
      body: JSON.stringify({
        action: 'check',
        id: acc?.id || id,
        apiKey: targetKey,
        email: acc?.email
      })
    });
    const data = await res.json();

    if (data.success && data.account) {
      const list = getLocalAccounts();
      const idx = list.findIndex(a => 
        a.id === (acc?.id || id) || 
        a.apiKey === (acc?.apiKey || apiKey) || 
        (acc?.email && a.email && a.email.toLowerCase().trim() === acc.email.toLowerCase().trim())
      );
      if (idx >= 0) {
        list[idx] = { ...list[idx], ...data.account };
        saveLocalAccounts(list);
      }

      showNotice(data.message, data.account.isLive ? 'success' : 'error');
      loadAccountsList();
    } else {
      showNotice(data.error || 'Kiểm tra tài khoản thất bại', 'error');
    }
  } catch (err) {
    showNotice(`Lỗi kiểm tra live: ${err.message}`, 'error');
  } finally {
    if (checkBtn) {
      checkBtn.disabled = false;
      checkBtn.innerHTML = '🔍 Check Live';
    }
  }
}

async function checkAllAccountsLive() {
  const btn = document.getElementById('btnCheckAllLive');
  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '⏳ Đang kiểm tra toàn bộ...';
  }

  try {
    const localList = getLocalAccounts();
    // A single Bearer authorises the call; only records already in the pool are
    // checked, and live metrics persist only for accounts this key owns.
    const bearerKey = (localList.find(a => a.apiKey === currentApiKey)?.apiKey) ||
      localList.find(a => a.apiKey)?.apiKey || '';
    if (!bearerKey) {
      showNotice('Chưa có API key nào trên trình duyệt: kết nối tài khoản trước khi Check All.', 'error');
      return;
    }
    const res = await fetch('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearerKey}` },
      body: JSON.stringify({
        action: 'check_all',
        accounts: localList.map(a => ({ id: a.id, email: a.email, apiKey: a.apiKey }))
      })
    });
    const data = await res.json();

    if (data.success && Array.isArray(data.results)) {
      const list = getLocalAccounts();
      data.results.forEach(resAcc => {
        const idx = list.findIndex(a => 
          a.id === resAcc.id || 
          (resAcc.email && a.email && a.email.toLowerCase().trim() === resAcc.email.toLowerCase().trim())
        );
        if (idx >= 0) {
          list[idx] = { ...list[idx], ...resAcc };
        }
      });
      saveLocalAccounts(list);

      showNotice(data.message, 'success');
      loadAccountsList();
    } else {
      showNotice(data.error || 'Kiểm tra tài khoản thất bại', 'error');
    }
  } catch (err) {
    showNotice(`Lỗi kiểm tra live: ${err.message}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    }
  }
}

async function deleteAccount(id, email) {
  if (!confirm(`Bạn có chắc muốn xóa tài khoản ${email || id} khỏi pool?`)) return;
  try {
    const local = getLocalAccounts().find(a =>
      (id && a.id === id) || (email && a.email && a.email.toLowerCase().trim() === email.toLowerCase().trim())
    );
    if (!local || !local.apiKey) {
      showNotice('Không có key của tài khoản này trong trình duyệt — không thể xóa trên server.', 'error');
      return;
    }
    const res = await fetch('/api/accounts', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${local.apiKey}` },
      body: JSON.stringify({ id: local.id || id, apiKey: local.apiKey })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success !== true) {
      showNotice(data.error || 'Không xóa được tài khoản trên server', 'error');
      return;
    }

    const list = getLocalAccounts().filter(a => 
      a.id !== id && (!email || a.email.toLowerCase().trim() !== email.toLowerCase().trim())
    );
    saveLocalAccounts(list);

    loadAccountsList();
    showNotice('Đã xóa tài khoản khỏi pool', 'info');
  } catch (e) {
    alert('Lỗi: ' + e.message);
  }
}

function syncActiveApiKeyEverywhere(apiKey, accountData = {}) {
  if (!apiKey) return;
  currentApiKey = apiKey;
  localStorage.setItem('muse_api_key', apiKey);

  // 1. Tab 1 - Tích hợp API (Active Key & Base URL)
  const displayKey = document.getElementById('displayApiKey');
  if (displayKey) displayKey.value = apiKey;

  const displayBase = document.getElementById('displayBaseUrl');
  if (displayBase) displayBase.value = currentBaseUrl;

  // 2. Tab 2 - Xưởng Phim Drama Muse (Header Key Pill)
  const dramaKeyEl = document.getElementById('dramaBoundApiKey');
  if (dramaKeyEl) {
    dramaKeyEl.textContent = `${apiKey.slice(0, 14)}...`;
    dramaKeyEl.title = apiKey;
  }

  // 3. Tab 1 - Active Status Badge
  const badge = document.getElementById('badgeActiveStatus');
  if (badge) {
    badge.className = 'status-tag active';
    badge.textContent = `Active (${accountData.plan || 'Pro / Unlimited'})`;
  }

  // 4. Tab 1 - Code Integration Snippets (NextChat, LobeChat, Cherry Studio)
  updateIntegrationCodes(apiKey);

  // 5. Tab 1 - Tokens & Quota (if provided)
  if (accountData.quota) {
    const q = accountData.quota;
    const quotaNumbers = document.getElementById('quotaNumbers');
    if (quotaNumbers && typeof q.remaining === 'number' && typeof q.total === 'number') {
      quotaNumbers.textContent = `${q.remaining.toLocaleString()} / ${q.total.toLocaleString()} tokens`;
    }
    const quotaFill = document.getElementById('quotaFill');
    if (quotaFill && typeof q.used === 'number' && typeof q.total === 'number' && q.total > 0) {
      const pct = Math.min(100, Math.round((q.used / q.total) * 100));
      quotaFill.style.width = `${pct}%`;
    }
  }

  if (accountData.cookies) {
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el && val) el.textContent = val;
    };
    setVal('valHatchSess', accountData.cookies.hatch_sess);
    setVal('valHatchGw', accountData.cookies.hatch_gw);
    setVal('valHatchVml', accountData.cookies.hatch_vml);
    setVal('valHatchDevice', accountData.cookies.hatch_native_auth_device);
  }
}

function useAccountAsActive(apiKey) {
  if (!apiKey) {
    showNotice('Key đầy đủ chỉ hiện với tài khoản đang dùng. Hãy nạp lại Cookie hoặc kết nối lại tài khoản này để lấy key.', 'error');
    return;
  }
  const localList = getLocalAccounts();
  const acc = localList.find(a => a.apiKey === apiKey) || {};
  syncActiveApiKeyEverywhere(apiKey, acc);
  loadAccountsList();
  showNotice('Đã đồng bộ và chuyển sang dùng API Key này!', 'success');
}

// ========================================================
// 🌐 CHROME AUTO-CONNECT & DIRECT BROWSER BRIDGE
// ========================================================
let isExtensionDetected = false;
let pendingChromeSyncResolve = null;

function initChromeAutoConnector() {
  const statusText = document.getElementById('chromeStatusText');

  if (document.documentElement.getAttribute('data-muse-extension-installed') === 'true' ||
      window.sessionStorage.getItem('muse_extension_installed') === 'true') {
    isExtensionDetected = true;
    if (statusText) statusText.textContent = '🟢 Tiện ích Chrome sẵn sàng';
  }

  // Listen for window messages from extension content script or a muse.ai tab
  window.addEventListener('message', async (event) => {
    if (!event.data) return;
    const sameWindow = event.source === window;
    const fromMuseTab = MUSE_TAB_ORIGINS.includes(event.origin);
    if (!sameWindow && !fromMuseTab) return;

    if (event.data.type === 'MUSE_EXTENSION_PING') {
      isExtensionDetected = true;
      if (statusText) statusText.textContent = '🟢 Tiện ích Chrome kết nối';
    }

    if (event.data.type === 'MUSE_SESSION_EXTRACTED' && event.data.apiKey) {
      syncActiveApiKeyEverywhere(event.data.apiKey, event.data.account);
      showNotice('🎉 Đã đồng bộ và kích hoạt API Key từ tab Muse AI!', 'success');
      loadAccountsList();
    }

    if (event.data.type === 'MUSE_CHROME_AUTO_DETECTED') {
      isExtensionDetected = true;
      if (statusText) statusText.textContent = '🟢 Phát hiện phiên Muse đang mở';
      const cookiesData = event.data.cookies || event.data.data?.cookies || {};
      const cookieStr = event.data.cookieString || event.data.data?.cookieString || '';
      
      if (!currentApiKey || currentApiKey.includes('your-api-key') || !localStorage.getItem('muse_api_key')) {
        await handleChromeSessionData({ cookieString: cookieStr, cookies: cookiesData });
      }
    }

    if (event.data.type === 'MUSE_CHROME_AUTO_SYNC_RESPONSE') {
      isExtensionDetected = true;
      if (pendingChromeSyncResolve) {
        pendingChromeSyncResolve(event.data);
        pendingChromeSyncResolve = null;
      }
    }
  });

  window.postMessage({ type: 'MUSE_EXTENSION_QUERY' }, '*');
}

async function triggerChromeAutoConnect() {
  const btn = document.getElementById('btnAutoConnectChrome');
  const originalText = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '⏳ Đang quét trình duyệt...';
  }
  showNotice('Đang dò tìm phiên Muse AI trên trình duyệt Chrome...', 'info');

  let syncResult = null;
  try {
    const promise = new Promise((resolve) => {
      pendingChromeSyncResolve = resolve;
      window.postMessage({ type: 'MUSE_CHROME_AUTO_SYNC_REQUEST' }, '*');
      setTimeout(() => {
        if (pendingChromeSyncResolve === resolve) {
          pendingChromeSyncResolve = null;
          resolve({ success: false, timeout: true });
        }
      }, 1400);
    });

    syncResult = await promise;
  } catch (e) {
    syncResult = { success: false, error: e.message };
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalText;
    }
  }

  if (syncResult && syncResult.success && syncResult.cookieString) {
    await handleChromeSessionData(syncResult);
    showNotice('🎉 Đã tự động kết nối tài khoản Muse từ Chrome thành công!', 'success');
  } else {
    // Open the 1-Click DevTools Console Modal
    openDevToolsSnippetModal();
  }
}

async function handleChromeSessionData(data) {
  try {
    const res = await fetch('/api/auth/extract-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cookieString: data.cookieString,
        cookies: data.cookies,
        email: data.email || 'chrome_user@muse.ai'
      })
    });
    const result = await res.json();
    if (result.success) {
      handleAuthSuccess(result);
      const statusText = document.getElementById('chromeStatusText');
      if (statusText) statusText.textContent = result.liveVerified ? '🟢 Đã kết nối phiên thật' : '🟡 Đã kết nối (thiếu hatch_sess)';
      showNotice(result.warning || result.message || 'Đã kích hoạt API Key từ Chrome!', result.warning ? 'info' : 'success');
    } else {
      showNotice([result.error, result.hint].filter(Boolean).join(' ') || 'Tiện ích Chrome gửi phiên không hợp lệ.', 'error');
    }
  } catch (err) {
    console.error('Error handling chrome session data:', err);
    showNotice('Không gọi được máy chủ (Failed to fetch). Kiểm tra mạng rồi thử lại.', 'error');
  }
}

// This function is serialized with toString() and pasted into the muse.ai
// console (or a bookmarklet), so it must stay self-contained and must not use
// `//` comments or template literals that depend on this file's scope.
function museConnectSnippet(gateway, autoRedirect, apiBase) {
  apiBase = apiBase || gateway;
  var ORIGINS = ['https://muse.ai', 'https://www.muse.ai'];
  var PANEL_ID = 'muse-connect-panel';

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function panel(color, html) {
    var old = document.getElementById(PANEL_ID);
    if (old) old.remove();
    var el = document.createElement('div');
    el.id = PANEL_ID;
    el.style.cssText = 'position:fixed;top:20px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#0b1220;color:#e2e8f0;border:2px solid ' + color + ';padding:18px 22px;border-radius:14px;font-size:13px;line-height:1.65;font-family:system-ui,sans-serif;box-shadow:0 18px 50px rgba(0,0,0,.6);max-width:440px;width:92%;text-align:left;';
    el.innerHTML = html;
    document.body.appendChild(el);
    return el;
  }

  function fail(title, detail, hint) {
    return panel('#ef4444', '<div style="font-weight:800;color:#ef4444;font-size:14px;margin-bottom:6px;">' + esc(title) + '</div><div>' + esc(detail) + '</div>' + (hint ? '<div style="margin-top:8px;color:#fca5a5;">' + esc(hint) + '</div>' : ''));
  }

  function getJson(path, timeoutMs) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, timeoutMs);
    return fetch(path, { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: ctrl.signal })
      .then(function (res) { return res.json().catch(function () { return {}; }); })
      .then(function (data) { return { ok: true, data: data || {} }; })
      .catch(function (err) { return { ok: false, error: (err && err.name === 'AbortError') ? 'Hết thời gian chờ' : (err && err.message) }; })
      .then(function (result) { clearTimeout(timer); return result; });
  }

  function copyText(text, button) {
    var label = button.textContent;
    var done = function () { button.textContent = '✓ Đã sao chép'; setTimeout(function () { button.textContent = label; }, 2000); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { window.prompt('Sao chép API key:', text); });
    } else {
      window.prompt('Sao chép API key:', text);
    }
  }

  (async function run() {
    if (ORIGINS.indexOf(location.origin) === -1) {
      fail(
        'Mã này đang chạy ở sai trang',
        'Bạn đang ở ' + location.origin + '. Mã kết nối chỉ đọc được cookie phiên Muse khi chạy ngay trên tab muse.ai đã đăng nhập.',
        'Hãy mở https://muse.ai, đăng nhập, bấm F12 → tab Console rồi dán lại mã này. Không chạy trên chrome://new-tab-page hay tab khác.'
      );
      return;
    }

    panel('#38bdf8', '⏳ Đang đọc phiên Muse và xin API key…');

    var session = await getJson('/api/session?vm_state=live', 12000);
    var falco = await getJson('/api/falco', 12000);
    var user = (falco.data && falco.data.user) || {};
    var cookieStr = document.cookie || '';

    ['hatch_sess', 'hatch_gw', 'hatch_vml', 'hatch_native_auth_device'].forEach(function (name) {
      if (cookieStr.indexOf(name + '=') !== -1) return;
      try {
        var stored = localStorage.getItem(name) || sessionStorage.getItem(name);
        if (stored) cookieStr += (cookieStr ? '; ' : '') + name + '=' + stored;
      } catch (e) { /* storage can be blocked, cookies are still used */ }
    });

    var uid = user.identifier || ('user_' + Date.now().toString(36));
    var payload = {
      cookieString: cookieStr,
      email: user.email || ('meta_' + uid + '@muse.ai'),
      meta_user: user.identifier ? user : null,
      quota: (session.data && session.data.quota) || undefined,
      plan: 'Pro / Unlimited',
      vm_state: (session.data && session.data.vm_state) || 'RUNNING'
    };

    var response;
    var data;
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 20000);
    try {
      response = await fetch(apiBase + '/api/auth/extract-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal
      });
      data = await response.json().catch(function () { return {}; });
    } catch (err) {
      clearTimeout(timer);
      var reason = (err && err.name === 'AbortError')
        ? 'Router không phản hồi sau 20 giây.'
        : 'Không gọi được ' + apiBase + ' (Failed to fetch).';
      fail('Không kết nối được router', reason, 'Kiểm tra mạng, mở ' + gateway + ' trong tab mới để chắc web app còn sống, rồi chạy lại mã. Cách khác: dùng tab "Dán Cookie / Session" trên web app.');
      return;
    }
    clearTimeout(timer);

    if (!response.ok || !data.success) {
      fail('Kết nối thất bại', (data && data.error) || ('Gateway trả về HTTP ' + response.status), (data && data.hint) || '');
      return;
    }

    try {
      if (window.opener) {
        window.opener.postMessage({ type: 'MUSE_SESSION_EXTRACTED', apiKey: data.apiKey, account: data.account }, gateway);
      }
    } catch (e) { /* the key is still shown below */ }

    var box = panel('#10b981', '');
    var head = document.createElement('div');
    head.style.cssText = 'font-weight:800;color:#10b981;font-size:14px;';
    head.textContent = 'Đã kết nối và cấp API key';
    var meta = document.createElement('div');
    meta.style.cssText = 'margin-top:4px;color:#94a3b8;';
    meta.textContent = ((data.account && data.account.email) || '') + ((data.account && data.account.status) ? ' · ' + data.account.status : '');
    var keyBox = document.createElement('div');
    keyBox.style.cssText = 'margin-top:10px;font-family:ui-monospace,monospace;font-size:12px;word-break:break-all;background:rgba(255,255,255,.06);padding:8px 10px;border-radius:8px;color:#a7f3d0;';
    keyBox.textContent = data.apiKey;
    var actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;';
    var copyBtn = document.createElement('button');
    copyBtn.textContent = 'Sao chép API key';
    copyBtn.style.cssText = 'background:#fff;color:#047857;border:none;padding:7px 14px;border-radius:7px;font-weight:700;cursor:pointer;font-size:12px;';
    copyBtn.onclick = function () { copyText(data.apiKey, copyBtn); };
    var openLink = document.createElement('a');
    openLink.textContent = 'Mở Web App với key này';
    openLink.href = gateway + '/?activated_key=' + encodeURIComponent(data.apiKey) + '&from=console';
    openLink.target = '_blank';
    openLink.rel = 'noopener';
    openLink.style.cssText = 'background:rgba(255,255,255,.2);color:#fff;padding:7px 14px;border-radius:7px;text-decoration:none;font-weight:700;font-size:12px;';
    var closeBtn = document.createElement('button');
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = 'position:absolute;top:8px;right:10px;background:none;border:none;color:#94a3b8;font-size:16px;cursor:pointer;';
    closeBtn.onclick = function () { box.remove(); };
    box.style.position = 'fixed';
    actions.appendChild(copyBtn);
    actions.appendChild(openLink);
    box.appendChild(closeBtn);
    box.appendChild(head);
    box.appendChild(meta);
    box.appendChild(keyBox);
    box.appendChild(actions);
    if (data.warning) {
      var warn = document.createElement('div');
      warn.style.cssText = 'margin-top:10px;color:#fbbf24;font-size:12px;';
      warn.textContent = data.warning;
      box.appendChild(warn);
    }
    if (!session.ok || !falco.ok) {
      var note = document.createElement('div');
      note.style.cssText = 'margin-top:8px;color:#94a3b8;font-size:11px;';
      note.textContent = 'Ghi chú: /api/session ' + (session.ok ? 'OK' : 'lỗi') + ', /api/falco ' + (falco.ok ? 'OK' : 'lỗi') + ' — không ảnh hưởng tới API key.';
      box.appendChild(note);
    }
    if (autoRedirect) {
      var jump = document.createElement('div');
      jump.style.cssText = 'margin-top:10px;color:#a7f3d0;font-size:12px;';
      jump.textContent = 'Đang chuyển về Web App để kích hoạt key…';
      box.appendChild(jump);
      setTimeout(function () {
        location.href = gateway + '/?activated_key=' + encodeURIComponent(data.apiKey) + '&from=mobile';
      }, 1400);
    }
    console.log('[Muse] Kết nối thành công, API key:', data.apiKey);
  })();
}

function buildMuseConnectCode(gateway, autoRedirect, apiBase) {
  return '(' + museConnectSnippet.toString() + ')(' + JSON.stringify(gateway) + ', ' + JSON.stringify(Boolean(autoRedirect)) + ', ' + JSON.stringify(apiBase || gateway) + ');';
}

function buildMuseBookmarklet(gateway, apiBase) {
  return 'javascript:' + encodeURIComponent(buildMuseConnectCode(gateway, true, apiBase));
}

function openDevToolsSnippetModal() {
  const modal = document.getElementById('modalDevToolsSnippet');
  const codeArea = document.getElementById('consoleSnippetCode');
  if (modal) modal.style.display = 'flex';
  if (codeArea) codeArea.value = buildMuseConnectCode(window.location.origin, false, routerOrigin());
}

function openCookieConnect() {
  switchTab('tab-login');
  closeDevToolsSnippetModal();
  closeAndroidConnectModal();
  const cookieBtn = document.getElementById('btnModeCookie');
  if (cookieBtn) cookieBtn.click();
  const form = document.getElementById('formCookie');
  if (form && form.scrollIntoView) form.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const input = document.getElementById('inputCookieStr');
  if (input) setTimeout(() => input.focus(), 350);
  showNotice('Mở muse.ai → DevTools → Application → Cookies, sao chép toàn bộ cookie rồi dán vào ô bên dưới.', 'info');
}

function closeDevToolsSnippetModal() {
  const modal = document.getElementById('modalDevToolsSnippet');
  if (modal) modal.style.display = 'none';
}

function copyConsoleSnippet() {
  const codeArea = document.getElementById('consoleSnippetCode');
  if (!codeArea) return;
  codeArea.select();
  navigator.clipboard.writeText(codeArea.value).then(() => {
    showNotice('📋 Đã sao chép mã! Hãy chuyển sang tab muse.ai -> Console -> Paste và gõ Enter.', 'success');
  }).catch(() => {
    document.execCommand('copy');
    showNotice('📋 Đã sao chép mã!', 'success');
  });
}

// Auto-refresh account pool when user switches back to this tab
window.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    loadAccountsList();
  }
});
window.addEventListener('focus', () => {
  loadAccountsList();
});

// ========================================================
// 📱 ANDROID QUICK-CONNECT & MOBILE SUITE
// ========================================================
function openAndroidConnectModal(initialTab = 'bookmarklet') {
  const modal = document.getElementById('modalAndroidConnect');
  if (!modal) return;
  modal.style.display = 'flex';

  // 1. Prepare Android Bookmarklet Code (same origin-guarded snippet as desktop)
  const gateway = window.location.origin;
  const bookmarklet = buildMuseBookmarklet(gateway, routerOrigin());

  const codeArea = document.getElementById('androidBookmarkletCode');
  if (codeArea) codeArea.value = bookmarklet;

  // 2. Prepare QR Sync Link
  const activeKey = currentApiKey || 'sk-muse-default';
  const syncUrl = `${gateway}/?activated_key=${encodeURIComponent(activeKey)}&from=qr_sync`;
  const qrImg = document.getElementById('androidQrImage');
  if (qrImg) {
    qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=250x250&margin=8&data=${encodeURIComponent(syncUrl)}`;
  }
  const urlPreview = document.getElementById('androidQrUrlPreview');
  if (urlPreview) urlPreview.textContent = syncUrl;

  switchAndroidSubtab(initialTab);
}

function closeAndroidConnectModal() {
  const modal = document.getElementById('modalAndroidConnect');
  if (modal) modal.style.display = 'none';
}

function switchAndroidSubtab(tabName) {
  const tabs = ['bookmarklet', 'qr', 'kiwi'];
  tabs.forEach(name => {
    const btn = document.getElementById(`btnAndroidTab${name === 'bookmarklet' ? 'Bookmarklet' : name === 'qr' ? 'QR' : 'Kiwi'}`);
    const pane = document.getElementById(`androidPane${name === 'bookmarklet' ? 'Bookmarklet' : name === 'qr' ? 'QR' : 'Kiwi'}`);
    if (btn) btn.classList.toggle('active', name === tabName);
    if (pane) pane.style.display = (name === tabName) ? 'block' : 'none';
  });
}

function copyAndroidBookmarklet() {
  const codeArea = document.getElementById('androidBookmarkletCode');
  if (!codeArea) return;
  codeArea.select();
  navigator.clipboard.writeText(codeArea.value).then(() => {
    showNotice('📋 Đã sao chép Bookmarklet! Hãy tạo Dấu trang trên Chrome Android và dán mã này vào URL.', 'success');
  }).catch(() => {
    document.execCommand('copy');
    showNotice('📋 Đã sao chép mã Bookmarklet!', 'success');
  });
}

function copyAndroidSyncUrl() {
  const urlPreview = document.getElementById('androidQrUrlPreview');
  const text = urlPreview ? urlPreview.textContent : window.location.href;
  navigator.clipboard.writeText(text).then(() => {
    showNotice('🔗 Đã sao chép link đồng bộ Android!', 'success');
  }).catch(() => {
    prompt('Link đồng bộ Android của bạn:', text);
  });
}

function openAndroidSyncLinkNewTab() {
  const urlPreview = document.getElementById('androidQrUrlPreview');
  if (urlPreview && urlPreview.textContent) {
    window.open(urlPreview.textContent, '_blank');
  }
}

// ========================================================
// 🧠 STANFORD CS229 & BPE TOKEN ESTIMATION CLIENT HELPERS
// ========================================================
let currentDecodingPreset = 'balanced';
let currentTemperature = 0.7;
let currentTopP = 0.9;

function estimateBpeTokensClient(text) {
  if (!text || typeof text !== 'string') return 0;
  const vietnameseAccents = (text.match(/[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđĐ]/gi) || []).length;
  const syntaxSymbols = (text.match(/[{}\[\]();:<>=!&|+\-*\/\\~^%$#@`"'.,\n]/g) || []).length;
  const words = text.trim().split(/\s+/).filter(Boolean);
  let tokens = 0;
  if (vietnameseAccents > 0) {
    tokens = Math.ceil(words.length * 1.45) + Math.ceil(vietnameseAccents * 0.45) + Math.ceil(syntaxSymbols * 0.5);
  } else {
    tokens = Math.ceil(words.length * 1.25) + Math.ceil(syntaxSymbols * 0.4);
  }
  const byteLen = new Blob([text]).size;
  return Math.max(1, Math.max(tokens, Math.ceil(byteLen / 3.4)));
}

function onChatInputChanged(val) {
  const badge = document.getElementById('liveTokenBadge');
  if (!badge) return;
  const tokens = val ? estimateBpeTokensClient(val) : 0;
  badge.textContent = `⚡ BPE: ~${tokens} tokens`;
  badge.classList.toggle('warning', tokens > 500);
}

function applyDecodingPreset(preset) {
  currentDecodingPreset = preset;
  const pillDet = document.getElementById('pillDet');
  const pillBal = document.getElementById('pillBal');
  const pillCre = document.getElementById('pillCre');
  const pillCus = document.getElementById('pillCus');
  const customBox = document.getElementById('customDecodingBox');

  [pillDet, pillBal, pillCre, pillCus].forEach(p => p && p.classList.remove('active'));
  if (customBox) customBox.style.display = 'none';

  if (preset === 'deterministic') {
    pillDet?.classList.add('active');
    currentTemperature = 0.1;
    currentTopP = 0.1;
  } else if (preset === 'balanced') {
    pillBal?.classList.add('active');
    currentTemperature = 0.7;
    currentTopP = 0.9;
  } else if (preset === 'creative') {
    pillCre?.classList.add('active');
    currentTemperature = 1.1;
    currentTopP = 0.95;
  }

  updateDecodingLabels();
}

function toggleCustomDecoding() {
  const customBox = document.getElementById('customDecodingBox');
  const pillCus = document.getElementById('pillCus');
  const pillDet = document.getElementById('pillDet');
  const pillBal = document.getElementById('pillBal');
  const pillCre = document.getElementById('pillCre');

  [pillDet, pillBal, pillCre].forEach(p => p && p.classList.remove('active'));
  pillCus?.classList.add('active');

  currentDecodingPreset = 'custom';
  if (customBox) {
    customBox.style.display = customBox.style.display === 'none' ? 'flex' : 'none';
  }
  updateDecodingLabels();
}

function onTempSliderChange(val) {
  currentTemperature = parseFloat(val);
  const valEl = document.getElementById('valTemp');
  if (valEl) valEl.textContent = currentTemperature.toFixed(2);
  currentDecodingPreset = 'custom';
  updateDecodingLabels();
}

function onTopPSliderChange(val) {
  currentTopP = parseFloat(val);
  const valEl = document.getElementById('valTopP');
  if (valEl) valEl.textContent = currentTopP.toFixed(2);
  currentDecodingPreset = 'custom';
  updateDecodingLabels();
}

function updateDecodingLabels() {
  const label = document.getElementById('currentDecodingLabel');
  if (!label) return;
  const presetNames = {
    deterministic: 'Chính xác (Argmax)',
    balanced: 'Cân bằng',
    creative: 'Sáng tạo (High Entropy)',
    custom: 'Tùy chỉnh'
  };
  label.textContent = `🎯 T: ${currentTemperature.toFixed(2)} | P: ${currentTopP.toFixed(2)} (${presetNames[currentDecodingPreset] || 'Custom'})`;
  const valTemp = document.getElementById('valTemp');
  const valTopP = document.getElementById('valTopP');
  const inputTemp = document.getElementById('inputTemp');
  const inputTopP = document.getElementById('inputTopP');
  if (valTemp) valTemp.textContent = currentTemperature.toFixed(2);
  if (valTopP) valTopP.textContent = currentTopP.toFixed(2);
  if (inputTemp) inputTemp.value = currentTemperature;
  if (inputTopP) inputTopP.value = currentTopP;
}

function onModelOrPersonaChange() {
  const model = document.getElementById('pgModel')?.value;
  if (model === 'muse-coder') {
    applyDecodingPreset('deterministic');
  } else if (model === 'muse-analyst') {
    applyDecodingPreset('deterministic');
  } else if (model === 'muse-creative') {
    applyDecodingPreset('creative');
  } else if (model === 'muse-researcher') {
    currentTemperature = 0.3;
    currentTopP = 0.4;
    currentDecodingPreset = 'custom';
    updateDecodingLabels();
  } else {
    applyDecodingPreset('balanced');
  }
  updateContextHealthMonitor();
}

function updateContextHealthMonitor() {
  const badge = document.getElementById('ctxHealthBadge');
  const fill = document.getElementById('ctxUsageFill');
  const msgCountEl = document.getElementById('ctxMsgCount');
  const tokensEl = document.getElementById('ctxTokensUsage');

  let totalTokens = 3;
  for (const m of chatHistory) {
    totalTokens += 4 + estimateBpeTokensClient(m.content || '');
  }

  const maxBudget = 16384;
  const percentage = Math.min(100, Math.round((totalTokens / maxBudget) * 100));

  if (fill) {
    fill.style.width = `${Math.max(4, percentage)}%`;
    if (percentage > 85) fill.style.background = '#ef4444';
    else if (percentage > 60) fill.style.background = '#f59e0b';
    else fill.style.background = '#10b981';
  }

  if (badge) {
    if (percentage > 85) {
      badge.textContent = '⚠️ Quá tải Attention';
      badge.style.color = '#ef4444';
    } else if (percentage > 60) {
      badge.textContent = '🟡 Cảnh báo O(T²)';
      badge.style.color = '#f59e0b';
    } else {
      badge.textContent = '🟢 Khỏe mạnh';
      badge.style.color = '#34d399';
    }
  }

  if (msgCountEl) msgCountEl.textContent = `${chatHistory.length} tin nhắn`;
  if (tokensEl) tokensEl.textContent = `~${totalTokens.toLocaleString()} / ${maxBudget.toLocaleString()} tokens (${percentage}%)`;
}

// 6. AI Playground (Streaming Chat & Image Gen)
function initPlayground() {
  const form = document.getElementById('chatForm');
  const input = document.getElementById('chatInput');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || isGenerating) return;

    input.value = '';
    onChatInputChanged('');
    appendChatMessage('user', text);
    chatHistory.push({ role: 'user', content: text });

    // Client-side Sliding Window Context Pruning (Preserve system prompt + max 20 messages)
    if (chatHistory.length > 20) {
      const systemMsgs = chatHistory.filter(m => m.role === 'system');
      const nonSystemMsgs = chatHistory.filter(m => m.role !== 'system');
      chatHistory = [...systemMsgs, ...nonSystemMsgs.slice(-18)];
    }
    updateContextHealthMonitor();

    const model = document.getElementById('pgModel').value;
    const isStream = document.getElementById('pgStream').checked;

    isGenerating = true;
    const sendBtn = document.getElementById('btnSendChat');
    sendBtn.disabled = true;

    // Create assistant message container
    const assistantMsgEl = appendChatMessage('assistant', '');
    const bubble = assistantMsgEl.querySelector('.msg-bubble');

    try {
      const response = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${currentApiKey}`
        },
        body: JSON.stringify({
          model: model,
          messages: chatHistory,
          stream: isStream,
          temperature: currentTemperature,
          top_p: currentTopP,
          preset: currentDecodingPreset
        })
      });

      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error?.message || `HTTP ${response.status}`);
      }

      if (isStream) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let fullReply = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const chunk = decoder.decode(value, { stream: true });
          const lines = chunk.split('\n');

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const dataStr = line.slice(6).trim();
              if (dataStr === '[DONE]') continue;
              try {
                const parsed = JSON.parse(dataStr);
                const delta = parsed.choices?.[0]?.delta?.content || '';
                fullReply += delta;
                bubble.innerHTML = renderMarkdown(fullReply);
                scrollChatToBottom();
              } catch {}
            }
          }
        }
        chatHistory.push({ role: 'assistant', content: fullReply });
      } else {
        const data = await response.json();
        const content = data.choices?.[0]?.message?.content || '';
        bubble.innerHTML = renderMarkdown(content);
        chatHistory.push({ role: 'assistant', content });
        scrollChatToBottom();
      }
      updateContextHealthMonitor();
    } catch (err) {
      bubble.textContent = `❌ Lỗi API: ${err.message}`;
    } finally {
      isGenerating = false;
      sendBtn.disabled = false;
    }
  });
}

function appendChatMessage(role, text) {
  const container = document.getElementById('chatMessages');
  const msg = document.createElement('div');
  msg.className = `message ${role}`;
  msg.innerHTML = `<div class="msg-bubble">${renderMarkdown(text)}</div>`;
  container.appendChild(msg);
  scrollChatToBottom();
  return msg;
}

function scrollChatToBottom() {
  const container = document.getElementById('chatMessages');
  container.scrollTop = container.scrollHeight;
}

function clearPlaygroundChat() {
  chatHistory = [];
  document.getElementById('chatMessages').innerHTML = `
    <div class="message system">
      <div class="msg-bubble">
        👋 Lịch sử chat đã được xóa. Hãy nhập tin nhắn bên dưới để tiếp tục.
      </div>
    </div>
  `;
  updateContextHealthMonitor();
}

function setPlaygroundMode(mode) {
  const btnChat = document.getElementById('btnModeChat');
  const btnImg = document.getElementById('btnModeImage');
  const paneChat = document.getElementById('pgChatPane');
  const paneImg = document.getElementById('pgImagePane');

  if (mode === 'chat') {
    btnChat.classList.add('active');
    btnImg.classList.remove('active');
    paneChat.style.display = 'flex';
    paneImg.style.display = 'none';
  } else {
    btnImg.classList.add('active');
    btnChat.classList.remove('active');
    paneChat.style.display = 'none';
    paneImg.style.display = 'flex';
  }
}

function makeImageError(message) {
  const box = document.createElement('div');
  box.className = 'image-card';
  box.style.cssText = 'padding:16px;border:1px solid rgba(239,68,68,.45);background:rgba(127,29,29,.25);color:#fca5a5;font-size:13px;line-height:1.6;';
  box.textContent = message;
  return box;
}

async function generateImage() {
  const promptInput = document.getElementById('imagePrompt');
  const prompt = promptInput.value.trim();
  const btn = document.getElementById('btnGenImage');
  const container = document.getElementById('imageResultContainer');

  if (!prompt) {
    alert('Vui lòng nhập mô tả ảnh (prompt)!');
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Đang vẽ ảnh với Muse AI... ⏳';

  try {
    const res = await fetch('/v1/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${currentApiKey}`
      },
      body: JSON.stringify({ prompt, n: 1 })
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok || !data.data || !data.data[0]) {
      const message = (data.error && data.error.message) || 'Máy chủ không trả về ảnh. Vui lòng thử lại.';
      container.prepend(makeImageError(message));
      alert(message);
      return;
    }

    const imageUrl = data.data[0].url;
    const card = document.createElement('div');
    card.className = 'image-card';

    const img = document.createElement('img');
    img.src = imageUrl;
    img.alt = prompt;
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      card.replaceWith(makeImageError('Ảnh không tải được: dịch vụ tạo ảnh có thể đang bận. Prompt đã gửi: "' + prompt + '". Vui lòng thử lại sau.'));
    });

    const info = document.createElement('div');
    info.style.cssText = 'padding: 10px; font-size: 12px; color: var(--text-muted);';
    const promptLine = document.createElement('p');
    const label = document.createElement('strong');
    label.textContent = 'Prompt: ';
    promptLine.appendChild(label);
    promptLine.appendChild(document.createTextNode(prompt));
    const link = document.createElement('a');
    link.href = imageUrl;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'Mở ảnh gốc ↗';
    link.style.cssText = 'color: var(--primary); text-decoration: none; display: inline-block; margin-top: 6px;';

    info.appendChild(promptLine);
    info.appendChild(link);
    card.appendChild(img);
    card.appendChild(info);
    container.prepend(card);
  } catch (e) {
    alert('Lỗi tạo ảnh: ' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Tạo ảnh AI 🎨';
  }
}

// 7. Utility Functions
function copyField(elementId) {
  const input = document.getElementById(elementId);
  if (!input) return;

  input.select();
  navigator.clipboard.writeText(input.value).then(() => {
    const btn = event?.target;
    if (btn) {
      const oldText = btn.textContent;
      btn.textContent = 'Copied! ✅';
      setTimeout(() => { btn.textContent = oldText; }, 1500);
    }
  }).catch(() => {
    document.execCommand('copy');
  });
}

function toggleTokensAccordion() {
  const content = document.getElementById('tokensAccordionContent');
  const arrow = document.getElementById('accordionArrow');
  const isHidden = content.hidden;
  content.hidden = !isHidden;
  arrow.textContent = isHidden ? '▲' : '▼';
}

function showNotice(msg, type) {
  const box = document.getElementById('authNotice');
  if (box) {
    if (!msg) {
      box.hidden = true;
    } else {
      box.hidden = false;
      box.className = `alert-box ${type}`;
      box.textContent = msg;
    }
  }

  // Floating Toast Notification for multi-tab user experience
  if (msg) {
    let toast = document.getElementById('appFloatingToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'appFloatingToast';
      document.body.appendChild(toast);
    }
    const colorStyles = {
      success: 'background: rgba(6, 78, 59, 0.95); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.4);',
      error: 'background: rgba(127, 29, 29, 0.95); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.4);',
      info: 'background: rgba(30, 58, 138, 0.95); color: #60a5fa; border: 1px solid rgba(59, 130, 246, 0.4);'
    };
    const baseStyle = 'position: fixed; bottom: 24px; right: 24px; z-index: 9999; padding: 12px 20px; border-radius: 10px; font-size: 13px; font-weight: 600; box-shadow: 0 8px 24px rgba(0,0,0,0.5); display: flex; align-items: center; gap: 8px; transition: all 0.3s ease; opacity: 1; transform: translateY(0); ';
    toast.style.cssText = baseStyle + (colorStyles[type] || colorStyles.info);
    toast.innerHTML = msg;
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(12px)';
    }, 4000);
  }
}

function setButtonLoading(btn, isLoading) {
  const text = btn.querySelector('.btn-text');
  const spinner = btn.querySelector('.spinner');
  btn.disabled = isLoading;
  if (text) text.style.opacity = isLoading ? '0.7' : '1';
  if (spinner) spinner.hidden = !isLoading;
}

function renderMarkdown(text) {
  if (!text) return '';
  // Basic markdown sanitizer and renderer for code blocks and bold
  let html = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  // Code blocks ```code```
  html = html.replace(/```([a-z0-9]*)\n([\s\S]*?)```/gi, (_, lang, code) => {
    return `<pre><code class="code-block">${code}</code></pre>`;
  });

  // Inline code `code`
  html = html.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');

  // Bold **text**
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  // Newlines
  html = html.replace(/\n/g, '<br>');

  return html;
}


// ========================================================
// 🎬 VIETNAMESE DRAMA MUSE STUDIO PIPELINE CONTROLLER
// ========================================================
let currentDramaProduction = null;
let currentRecordedVideoBlob = null;
let isPipelineRunning = false;
let canvasAnimId = null;
let isCanvasPlaying = false;
let currentSceneIndex = 0;
let sceneTimeElapsed = 0;

const DRAMA_IDEAS_POOL = [
  "Chàng rể lái xe ôm công nghệ bị cả dòng họ vợ sỉ nhục trong tiệc mừng thọ, thực chất là người thừa kế duy nhất của đế chế nghìn tỷ.",
  "Cô con dâu nghèo bị mẹ chồng ép ký giấy từ con và đuổi đi trong đêm mưa, 3 năm sau trở lại với tư cách Chủ tịch tập đoàn mua lại toàn bộ công ty gia đình chồng.",
  "Người mẹ đơn thân nhặt ve chai nuôi con trai vào đại học, ngày cưới con lại bị mẹ vợ cấm không cho bước vào sảnh chính nhà hàng.",
  "Nữ chủ tịch giả danh nhân viên tập sự để thử lòng vị hôn phu, vạch trần bộ mặt thật của kẻ bắt cá hai tay ngay trước thềm đám cưới.",
  "Hai chị em sinh đôi bị tráo đổi số phận từ nhỏ ở vùng quê nghèo, sau 20 năm gặp lại tại phiên tòa phân chia thừa kế nghìn tỷ."
];

function goToDramaStudioWithKey() {
  switchTab('tab-drama');
  const dramaKeyEl = document.getElementById('dramaBoundApiKey');
  if (dramaKeyEl && currentApiKey) {
    dramaKeyEl.textContent = `${currentApiKey.slice(0, 14)}...`;
    dramaKeyEl.title = currentApiKey;
  }
  const ideaEl = document.getElementById('dramaIdea');
  if (ideaEl && !ideaEl.value.trim()) {
    suggestDramaIdeas();
  }
}

function suggestDramaIdeas() {
  const randomIdea = DRAMA_IDEAS_POOL[Math.floor(Math.random() * DRAMA_IDEAS_POOL.length)];
  const el = document.getElementById('dramaIdea');
  if (el) el.value = randomIdea;
}

function switchDramaSubtab(tabId) {
  document.querySelectorAll('.drama-subtab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('onclick')?.includes(tabId));
  });
  document.querySelectorAll('.drama-pane').forEach(pane => {
    pane.classList.toggle('active', pane.id === tabId);
  });
}

function updatePipelineStep(stepNumber, state) {
  const el = document.getElementById(`step${stepNumber}`);
  if (!el) return;
  el.classList.remove('active', 'completed');
  if (state === 'active') {
    el.classList.add('active');
  } else if (state === 'completed') {
    el.classList.add('completed');
    const icon = el.querySelector('.step-icon');
    if (icon) icon.textContent = '✓';
  }
  const label = document.getElementById('pipelineProgressLabel');
  if (label && state === 'completed') {
    label.textContent = `${stepNumber} / 7 Hoàn tất`;
  }
}

async function startDramaFullPipeline() {
  if (isPipelineRunning) return;

  const idea = document.getElementById('dramaIdea')?.value.trim() || DRAMA_IDEAS_POOL[0];
  const genre = document.getElementById('dramaGenre')?.value || 'Tổng tài ngầm / Bí mật thân phận';
  const durationMinutes = parseInt(document.getElementById('dramaDuration')?.value || '5', 10);
  const narratorAccent = document.getElementById('dramaAccent')?.value || 'Nam Bắc Bộ 45 tuổi';
  const ending = document.getElementById('dramaEnding')?.value || 'Nhân quả xứng đáng';

  const btn = document.getElementById('btnStartPipeline');
  const btnText = document.getElementById('btnPipelineText');

  isPipelineRunning = true;
  btn.disabled = true;
  btnText.textContent = 'Đang sản xuất phim Drama... ⏳';

  // Reset steps
  for (let s = 1; s <= 7; s++) {
    const el = document.getElementById(`step${s}`);
    if (el) {
      el.classList.remove('active', 'completed');
      const icon = el.querySelector('.step-icon');
      if (icon) icon.textContent = String(s);
    }
  }

  try {
    // BƯỚC 1: Khởi tạo kịch bản với API Key Muse
    updatePipelineStep(1, 'active');
    
    const response = await fetch('/api/drama/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${currentApiKey || 'sk-muse-default'}`
      },
      body: JSON.stringify({
        idea,
        genre,
        durationMinutes,
        narratorAccent,
        ending,
        apiKey: currentApiKey
      })
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(errData.error || `Lỗi HTTP ${response.status}`);
    }

    const data = await response.json();
    currentDramaProduction = data;
    updatePipelineStep(1, 'completed');

    // BƯỚC 2: Tối ưu 20+ Prompts Muse IVS
    updatePipelineStep(2, 'active');
    renderDramaPrompts(data.prompts || []);
    renderDramaStory(data.title, data.storyMarkdown);
    await delay(400);
    updatePipelineStep(2, 'completed');

    // BƯỚC 3: Tạo phụ đề chuẩn SRT millisecond
    updatePipelineStep(3, 'active');
    renderDramaSubtitles(data.srtContent || '');
    await delay(400);
    updatePipelineStep(3, 'completed');

    // BƯỚC 4: Vẽ ảnh Storyboard Keyframes (qua Muse Image API)
    updatePipelineStep(4, 'active');
    await renderDramaStoryboard(data.scenes || []);
    updatePipelineStep(4, 'completed');

    // BƯỚC 5: Lồng tiếng AI Voice
    updatePipelineStep(5, 'active');
    renderDramaVoiceTracks(data.scenes || []);
    await delay(500);
    updatePipelineStep(5, 'completed');

    // BƯỚC 6: Dựng phim & Ghép hiệu ứng Ken Burns
    updatePipelineStep(6, 'active');
    await composeAndRenderVideo(data.scenes || []);
    updatePipelineStep(6, 'completed');

    // BƯỚC 7: Xuất bản Video Thành Phẩm
    updatePipelineStep(7, 'completed');
    switchDramaSubtab('dsub-video');
    alert(`🎉 Chúc mừng! Bộ phim drama "${data.title}" đã được sản xuất và xuất bản video thành công!`);

  } catch (err) {
    alert('Lỗi sản xuất phim: ' + err.message);
  } finally {
    isPipelineRunning = false;
    btn.disabled = false;
    btnText.textContent = '🚀 TẠO PHIM DRAMA TRỌN GÓI';
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Render subtab contents
function renderDramaPrompts(prompts) {
  const countEl = document.getElementById('dramaPromptsCount');
  if (countEl) countEl.textContent = `${prompts.length} Prompts Muse AI chuẩn IVS`;
  const listEl = document.getElementById('dramaPromptsList');
  if (!listEl) return;

  listEl.innerHTML = prompts.map((p, idx) => `
    <div class="prompt-item">
      <button type="button" class="btn-copy-mini" onclick="copyPromptItem(${idx})">Copy</button>
      <div id="drama_p_${idx}">${p}</div>
    </div>
  `).join('');
}

function copyPromptItem(idx) {
  const el = document.getElementById(`drama_p_${idx}`);
  if (!el) return;
  navigator.clipboard.writeText(el.textContent).then(() => {
    alert(`Đã copy Prompt ${idx + 1}!`);
  });
}

function copyAllDramaPrompts() {
  if (!currentDramaProduction || !currentDramaProduction.prompts) return;
  navigator.clipboard.writeText(currentDramaProduction.prompts.join('\n\n')).then(() => {
    alert(`Đã copy toàn bộ ${currentDramaProduction.prompts.length} prompts Muse AI!`);
  });
}

function renderDramaStory(title, markdown) {
  const titleEl = document.getElementById('dramaStoryTitle');
  const textEl = document.getElementById('dramaStoryMarkdown');
  if (titleEl) titleEl.textContent = title || 'Kịch bản Drama';
  if (textEl) textEl.value = markdown || '';
}

function renderDramaSubtitles(srtText) {
  const el = document.getElementById('dramaSrtText');
  if (el) el.value = srtText || '';
}

function downloadSrtDirect() {
  const srt = document.getElementById('dramaSrtText')?.value;
  if (!srt) return alert('Chưa có nội dung phụ đề!');
  const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${currentDramaProduction?.title || 'drama'}_subtitles.srt`;
  a.click();
}

async function renderDramaStoryboard(scenes) {
  const countEl = document.getElementById('sbCount');
  const gridEl = document.getElementById('dramaStoryboardGrid');
  if (countEl) countEl.textContent = `${scenes.length} hình ảnh phân cảnh điện ảnh AI`;
  if (!gridEl) return;

  gridEl.innerHTML = scenes.map(s => {
    const promptEnc = encodeURIComponent(s.visualPrompt || s.sceneName || 'cinematic drama');
    const directAiUrl = s.imageUrl || s.aiImageUrl || `https://image.pollinations.ai/prompt/${promptEnc}?width=1280&height=720&nologo=true&seed=${s.clipNumber * 7919}`;
    const proxyUrl = `/api/drama/image?scene=${s.clipNumber}&prompt=${promptEnc}&title=${encodeURIComponent(s.sceneName || '')}`;

    return `
      <div class="sb-card">
        <div class="sb-img-wrapper" style="position: relative; overflow: hidden; background: #000; min-height: 140px;">
          <span class="sb-badge" style="background: rgba(14, 165, 233, 0.85); color: #fff; font-weight: 700; z-index: 2;">Clip ${s.clipNumber}</span>
          <img src="${directAiUrl}" alt="${escapeQuotes(s.sceneName)}" loading="lazy" style="width: 100%; height: 100%; object-fit: cover; transition: transform 0.4s ease;" onerror="this.onerror=null;this.src='${proxyUrl}'">
        </div>
        <div class="sb-content">
          <div class="sb-scene-title" style="font-weight: 700; color: #fff; margin-bottom: 4px;">${s.sceneName}</div>
          <div class="sb-voice-preview" style="font-size: 12px; color: var(--text-muted); line-height: 1.4;">"${s.narration.slice(0, 60)}..."</div>
          <div style="margin-top: 10px; display: flex; gap: 8px; align-items: center;">
            <a href="${directAiUrl}" target="_blank" class="btn-copy-mini" style="text-decoration:none; display:inline-flex; align-items: center; gap: 4px; font-size:11px; background: rgba(56, 189, 248, 0.2); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.4); padding: 3px 8px; border-radius: 4px;">
              🔍 Xem Ảnh HD
            </a>
            <button type="button" class="btn-copy-mini" onclick="copyPromptItem(${s.clipNumber - 1})" style="font-size:11px; padding: 3px 8px; border-radius: 4px;">
              📋 Prompt
            </button>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

function renderDramaVoiceTracks(scenes) {
  const listEl = document.getElementById('dramaVoiceList');
  if (!listEl) return;

  listEl.innerHTML = scenes.map(s => `
    <div class="voice-track-item">
      <div class="voice-track-info">
        <span class="voice-actor-tag">🎙️ NARRATOR_001 (MC Lời bình) - Phân cảnh ${s.clipNumber}</span>
        <span class="voice-track-text">"${s.narration}"</span>
        ${s.dialogue ? `<span class="voice-actor-tag" style="color: #38bdf8; margin-top: 4px;">💬 ${s.dialogueOwner} (Thoại): "${s.dialogue}"</span>` : ''}
      </div>
      <button type="button" class="btn-player" onclick="speakText('${escapeQuotes(s.narration + ' ' + (s.dialogue || ''))}')">
        🔊 Nghe thử
      </button>
    </div>
  `).join('');
}

function escapeQuotes(str) {
  return str.replace(/'/g, "\\'").replace(/"/g, '&quot;');
}

function speakText(text) {
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'vi-VN';
  utterance.rate = 1.0;
  window.speechSynthesis.speak(utterance);
}

function speakAllScenesSequentially() {
  if (!currentDramaProduction || !currentDramaProduction.scenes) return;
  const fullText = currentDramaProduction.scenes.map(s => s.narration + '. ' + (s.dialogue ? s.dialogueOwner + ' nói: ' + s.dialogue : '')).join('. ');
  speakText(fullText);
}

// ========================================================
// 🎬 CINEMATIC VIDEO COMPOSER & MEDIA RECORDER ENGINE
// ========================================================
let audioCtx = null;
let currentBgmNode = null;

function initAudioContext() {
  if (!audioCtx) {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioContext();
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume();
  }
}

function playDramaticDrone(durationSec) {
  try {
    initAudioContext();
    if (currentBgmNode) {
      try { currentBgmNode.stop(); } catch {}
    }

    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    const filter = audioCtx.createBiquadFilter();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(65.41, audioCtx.currentTime); // C2 low dramatic drone
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(220, audioCtx.currentTime);

    gain.gain.setValueAtTime(0.01, audioCtx.currentTime);
    gain.gain.linearRampToValueAtTime(0.08, audioCtx.currentTime + 1.5);
    gain.gain.linearRampToValueAtTime(0.01, audioCtx.currentTime + durationSec);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(audioCtx.destination);

    osc.start();
    osc.stop(audioCtx.currentTime + durationSec);
    currentBgmNode = osc;
  } catch (e) {
    console.warn('WebAudio BGM note:', e);
  }
}

function drawCinematicBackdrop(ctx, width, height, sceneNum, sceneTitle, progress) {
  // Rich photorealistic dark film atmosphere with ambient cinematic lighting
  const bgGrad = ctx.createLinearGradient(0, 0, width, height);
  bgGrad.addColorStop(0, '#0a0d14');
  bgGrad.addColorStop(0.5, '#161e2e');
  bgGrad.addColorStop(1, '#05070a');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  // Soft atmospheric golden glow
  const glow = ctx.createRadialGradient(width / 2, height / 2, 50, width / 2, height / 2, 450);
  glow.addColorStop(0, 'rgba(245, 158, 11, 0.2)');
  glow.addColorStop(0.7, 'rgba(14, 165, 233, 0.08)');
  glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);

  // Elegant cinematic scene title & typography
  ctx.save();
  ctx.font = '700 26px "Plus Jakarta Sans", sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(sceneTitle || `Phân cảnh ${sceneNum}`, width / 2, height / 2 - 20);

  ctx.font = '500 14px "JetBrains Mono", monospace';
  ctx.fillStyle = '#38bdf8';
  ctx.fillText('⚡ ĐANG KẾT XUẤT HÌNH ẢNH ĐIỆN ẢNH AI...', width / 2, height / 2 + 25);
  ctx.restore();
}

function drawWrappedSubtitle(ctx, text, x, y, maxWidth, lineHeight, textColor) {
  if (!text) return;
  const words = text.split(' ');
  const lines = [];
  let currentLine = '';

  ctx.font = 'bold 24px "Plus Jakarta Sans", sans-serif';

  for (let n = 0; n < words.length; n++) {
    const testLine = currentLine + words[n] + ' ';
    const metrics = ctx.measureText(testLine);
    if (metrics.width > maxWidth && n > 0) {
      lines.push(currentLine.trim());
      currentLine = words[n] + ' ';
    } else {
      currentLine = testLine;
    }
  }
  lines.push(currentLine.trim());

  // Show max 2 lines
  const displayLines = lines.slice(0, 2);
  const totalTextHeight = displayLines.length * lineHeight;
  const startY = y - totalTextHeight;

  // Measure max width for background pill
  let maxLineWidth = 0;
  for (const line of displayLines) {
    const w = ctx.measureText(line).width;
    if (w > maxLineWidth) maxLineWidth = w;
  }

  // Draw translucent dark background pill
  ctx.save();
  ctx.fillStyle = 'rgba(0, 0, 0, 0.78)';
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(x - maxLineWidth / 2 - 20, startY - 10, maxLineWidth + 40, totalTextHeight + 18, 10);
  } else {
    ctx.rect(x - maxLineWidth / 2 - 20, startY - 10, maxLineWidth + 40, totalTextHeight + 18);
  }
  ctx.fill();

  // Draw border outline & fill text
  ctx.lineWidth = 5;
  ctx.strokeStyle = '#000000';
  ctx.fillStyle = textColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';

  for (let i = 0; i < displayLines.length; i++) {
    const lineY = startY + i * lineHeight;
    ctx.strokeText(displayLines[i], x, lineY);
    ctx.fillText(displayLines[i], x, lineY);
  }
  ctx.restore();
}

async function loadSceneFrameWithRetry(url, { attempts = 2, onWait } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(url, { headers: { Accept: 'image/*' } });
      const type = (res.headers.get('content-type') || '').toLowerCase();

      if (res.ok && type.startsWith('image/')) {
        const blob = await res.blob();
        const objectUrl = URL.createObjectURL(blob);
        const img = new Image();
        const loaded = await new Promise((resolve) => {
          img.onload = () => resolve(true);
          img.onerror = () => resolve(false);
          img.src = objectUrl;
        });
        if (loaded) return img;
        URL.revokeObjectURL(objectUrl);
      } else {
        const data = await res.json().catch(() => ({}));
        const wait = Number(data.retry_after) || Number(res.headers.get('retry-after')) || 30;
        if (attempt < attempts - 1) {
          const delayMs = DramaTimeline.retryDelayMs(wait);
          if (onWait) onWait(Math.round(delayMs / 1000));
          await new Promise(r => setTimeout(r, delayMs));
        }
      }
    } catch (err) {
      if (attempt >= attempts - 1) return null;
      const delayMs = DramaTimeline.retryDelayMs(20);
      if (onWait) onWait(Math.round(delayMs / 1000));
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
  return null;
}

async function composeAndRenderVideo(scenes) {
  const canvas = document.getElementById('dramaCanvas');
  const videoOverlay = document.getElementById('videoOverlayEmpty');
  const videoPlayer = document.getElementById('renderedVideoPlayer');
  const downloadBtn = document.getElementById('btnDownloadVideo');
  if (!canvas) return;

  if (videoOverlay) videoOverlay.style.display = 'none';
  if (videoPlayer) {
    videoPlayer.style.display = 'none';
    videoPlayer.pause();
  }
  canvas.style.display = 'block';

  const ctx = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;

  // Load scene frames one at a time through the validated proxy. Pollinations has a
  // free-tier rate limit (about one image every 45 s), so firing them in parallel used
  // to bake the "Free limit reached" placeholder into the film.
  const scenesToRender = scenes.slice(0, Math.min(scenes.length, 12));
  const loadedImages = [];

  const statusLabel = document.getElementById('pipelineProgressLabel');
  if (statusLabel) statusLabel.textContent = `Đang tạo khung hình 0/${scenesToRender.length} (tuần tự để tránh giới hạn dịch vụ ảnh)...`;

  for (let index = 0; index < scenesToRender.length; index++) {
    const s = scenesToRender[index];
    const promptEnc = encodeURIComponent(s.visualPrompt || s.sceneName || 'cinematic drama');
    const proxyUrl = `/api/drama/image?scene=${s.clipNumber}&prompt=${promptEnc}&title=${encodeURIComponent(s.sceneName || '')}`;

    if (statusLabel) statusLabel.textContent = `Đang tạo khung hình ${index + 1}/${scenesToRender.length} (tuần tự)...`;

    const img = await loadSceneFrameWithRetry(proxyUrl, {
      attempts: 2,
      onWait: (seconds) => {
        if (statusLabel) statusLabel.textContent = `Dịch vụ tạo ảnh đang bận, chờ ${seconds}s rồi thử lại (${index + 1}/${scenesToRender.length})...`;
      }
    });

    if (!img) {
      if (statusLabel) statusLabel.textContent = 'Không dựng được video: dịch vụ tạo ảnh đang bận.';
      showNotice('Chưa dựng được video: dịch vụ tạo ảnh đang bận hoặc đã chạm giới hạn miễn phí. Không đưa ảnh chờ vào phim — vui lòng thử lại sau ít phút.', 'error');
      return;
    }

    loadedImages.push({ img, scene: s });
  }
    
  // Preserve scene order
  loadedImages.sort((a, b) => a.scene.clipNumber - b.scene.clipNumber);

  // Setup MediaRecorder
  let recordedChunks = [];
  let stream = canvas.captureStream(30);
  let mediaRecorder = null;
  try {
    mediaRecorder = new MediaRecorder(stream, { mimeType: 'video/webm; codecs=vp9' });
  } catch {
    try {
      mediaRecorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    } catch {
      console.warn('MediaRecorder not supported');
    }
  }

  if (mediaRecorder) {
    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) recordedChunks.push(e.data);
    };
    mediaRecorder.onstop = () => {
      currentRecordedVideoBlob = new Blob(recordedChunks, { type: 'video/webm' });
      if (videoPlayer) {
        videoPlayer.src = URL.createObjectURL(currentRecordedVideoBlob);
        videoPlayer.style.display = 'block';
        videoPlayer.controls = true;
        canvas.style.display = 'none';
      }
      if (downloadBtn) downloadBtn.disabled = false;
    };
    mediaRecorder.start();
  }

  // Animation timeline
  const durationPerSceneMs = DramaTimeline.sceneDurationMs(currentDramaProduction?.metadata?.clipSeconds);
  const totalScenes = loadedImages.length;
  const totalDurationMs = totalScenes * durationPerSceneMs;
  let startTime = performance.now();
  let lastSpokenSceneIdx = -1;

  // Play background dramatic drone
  playDramaticDrone(totalDurationMs / 1000);

  function drawFrame(currentTime) {
    const elapsed = currentTime - startTime;
    const sceneIdx = Math.min(totalScenes - 1, Math.floor(elapsed / durationPerSceneMs));
    const sceneProgress = (elapsed % durationPerSceneMs) / durationPerSceneMs;
    const current = loadedImages[sceneIdx];

    if (!current) return;

    // Trigger AI speech voice for current scene
    if (sceneIdx !== lastSpokenSceneIdx) {
      lastSpokenSceneIdx = sceneIdx;
      const textToSpeak = current.scene.narration + (current.scene.dialogue ? ' ' + current.scene.dialogue : '');
      speakText(textToSpeak);
    }

    // 1. Draw Background Image or Procedural Scenery
    ctx.clearRect(0, 0, width, height);

    if (current.img && current.img.complete && current.img.naturalWidth > 0) {
      // Ken Burns smooth camera motion on real AI photograph
      const scale = 1.0 + sceneProgress * 0.08;
      const panX = Math.sin(sceneProgress * Math.PI) * 16;
      const sw = width * scale;
      const sh = height * scale;
      const sx = -(sw - width) / 2 + panX;
      const sy = -(sh - height) / 2;
      ctx.drawImage(current.img, sx, sy, sw, sh);

      // Cinematic Vignette (Dramatic film edges)
      const vignette = ctx.createRadialGradient(width / 2, height / 2, width * 0.35, width / 2, height / 2, width * 0.75);
      vignette.addColorStop(0, 'rgba(0, 0, 0, 0)');
      vignette.addColorStop(1, 'rgba(0, 0, 0, 0.65)');
      ctx.fillStyle = vignette;
      ctx.fillRect(0, 0, width, height);
    } else {
      // Atmospheric cinematic backdrop if image is still loading
      drawCinematicBackdrop(ctx, width, height, current.scene.clipNumber, current.scene.sceneName, sceneProgress);
    }

    // 2. Cinematic Letterbox Bars
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, 40);
    ctx.fillRect(0, height - 40, width, 40);

    // 3. Top Watermark & Scene Title
    ctx.font = '600 15px "JetBrains Mono", monospace';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(`PROMPT ${String(current.scene.clipNumber).padStart(3, '0')} | VIETNAMESE DRAMA MUSE STUDIO PRO`, 30, 20);

    ctx.font = '500 13px "Plus Jakarta Sans", sans-serif';
    ctx.fillStyle = '#f59e0b';
    ctx.textAlign = 'right';
    ctx.fillText(current.scene.sceneName || '', width - 30, 20);

    // 4. Subtitle Drawing with Multi-line Wrapping & Translucent Pill
    const isNarration = sceneProgress < 0.58;
    const subText = isNarration ? current.scene.narration : (current.scene.dialogue ? `[${current.scene.dialogueOwner}]: "${current.scene.dialogue}"` : current.scene.narration);
    const subColor = isNarration ? '#fef08a' : '#ffffff';

    drawWrappedSubtitle(ctx, subText, width / 2, height - 60, width - 240, 32, subColor);

    // 5. Update Time Tracker
    const timeTrackEl = document.getElementById('videoTimeTrack');
    if (timeTrackEl) {
      const curSec = Math.floor(elapsed / 1000);
      const totalSec = Math.floor(totalDurationMs / 1000);
      timeTrackEl.textContent = `00:${String(curSec).padStart(2, '0')} / 00:${String(totalSec).padStart(2, '0')}`;
    }

    if (elapsed < totalDurationMs) {
      canvasAnimId = requestAnimationFrame(drawFrame);
    } else {
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
      }
    }
  }

  canvasAnimId = requestAnimationFrame(drawFrame);
}

function toggleCanvasPlay() {
  const videoPlayer = document.getElementById('renderedVideoPlayer');
  const icon = document.getElementById('playIconText');
  if (videoPlayer && videoPlayer.style.display !== 'none') {
    if (videoPlayer.paused) {
      videoPlayer.play();
      if (icon) icon.textContent = '⏸️ Tạm Dừng';
    } else {
      videoPlayer.pause();
      if (icon) icon.textContent = '▶️ Phát Video';
    }
  } else if (currentDramaProduction && currentDramaProduction.scenes) {
    composeAndRenderVideo(currentDramaProduction.scenes);
  }
}

function downloadRenderedVideo() {
  if (!currentRecordedVideoBlob) return alert('Chưa có video được render!');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(currentRecordedVideoBlob);
  a.download = `${currentDramaProduction?.title || 'vietnamese_drama'}.webm`;
  a.click();
}

function downloadAllDramaAssets() {
  if (!currentDramaProduction) return alert('Chưa có dự án phim nào được sản xuất!');

  const fullData = {
    title: currentDramaProduction.title,
    metadata: currentDramaProduction.metadata,
    prompts: currentDramaProduction.prompts,
    srtSubtitles: currentDramaProduction.srtContent,
    storyMarkdown: currentDramaProduction.storyMarkdown,
    scenes: currentDramaProduction.scenes
  };

  const blob = new Blob([JSON.stringify(fullData, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${currentDramaProduction.title}_production_package.json`;
  a.click();
  alert('Đã tải trọn bộ hồ sơ sản xuất phim Drama (.json)! Bạn có thể tải thêm file .SRT và .WEBM ở các nút bên cạnh.');
}


// ==========================================
// ⚡ KAIZEN UTILITIES: MAIL.TM & KEEPALIVE
// ==========================================
let mailTmPollInterval = null;
let currentMailTmToken = null;

async function createMailTmTempMail() {
  const btn = document.getElementById('btnMailTmCreate');
  const statusBox = document.getElementById('mailTmStatusBox');
  const statusText = document.getElementById('mailTmStatusText');
  const emailDisplay = document.getElementById('mailTmEmailDisplay');
  const otpResult = document.getElementById('mailTmOtpResult');
  const inputEmail = document.getElementById('inputEmail');

  btn.disabled = true;
  statusBox.style.display = 'block';
  statusText.textContent = 'Đang khởi tạo email tạm... ⏳';
  otpResult.style.display = 'none';

  try {
    const res = await fetch('/api/auth/mailtm-otp?action=create', { method: 'POST' });
    const data = await res.json();

    if (!data.success) throw new Error(data.error || 'Lỗi tạo mail');

    currentMailTmToken = data.token;
    emailDisplay.textContent = data.email;
    if (inputEmail) inputEmail.value = data.email;

    statusText.textContent = 'Đang lắng nghe mã OTP từ Muse... ⏳';
    
    // Copy email to clipboard automatically
    navigator.clipboard.writeText(data.email);
    alert(`🎉 Đã tạo thành công Email tạm:\n\n${data.email}\n\n(Đã tự động copy vào bộ nhớ tạm & điền vào ô đăng nhập. Hãy bấm gửi mã trên muse.ai!)`);

    // Start auto polling OTP every 3 seconds for up to 5 minutes
    if (mailTmPollInterval) clearInterval(mailTmPollInterval);
    let attempts = 0;
    mailTmPollInterval = setInterval(async () => {
      attempts++;
      if (attempts > 100) {
        clearInterval(mailTmPollInterval);
        statusText.textContent = 'Hết thời gian chờ (5 phút).';
        return;
      }
      try {
        const pollRes = await fetch('/api/auth/mailtm-otp?action=poll', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: currentMailTmToken })
        });
        const pollData = await pollRes.json();
        if (pollData.found && pollData.code) {
          clearInterval(mailTmPollInterval);
          statusText.textContent = 'Đã nhận được mã OTP!';
          otpResult.style.display = 'block';
          otpResult.textContent = `🔑 Mã OTP: ${pollData.code} (${pollData.subject})`;
          const inputPwd = document.getElementById('inputPassword');
          if (inputPwd) inputPwd.value = pollData.code;
          navigator.clipboard.writeText(pollData.code);
          alert(`🎉 ĐÃ NHẬN ĐƯỢC MÃ OTP TỪ MUSE:\n\n${pollData.code}\n\n(Đã tự động điền vào ô Mật khẩu/OTP!)`);
        }
      } catch (e) {
        console.warn('Poll OTP note:', e);
      }
    }, 3000);

  } catch (err) {
    alert('Lỗi tạo Mail.tm: ' + err.message);
    statusBox.style.display = 'none';
  } finally {
    btn.disabled = false;
  }
}

async function wakeCloudVmAndRenew() {
  const btn = document.getElementById('btnKeepaliveWake');
  btn.disabled = true;
  btn.textContent = '⏳ Đang đánh thức VM...';

  try {
    const res = await fetch('/api/auth/keepalive', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${currentApiKey}`
      }
    });

    const data = await res.json();
    if (data.success) {
      alert(`✅ THÀNH CÔNG:\n\n${data.message}\n\nCloud VM: ${data.vmState}\nVM ID: ${data.vmId}`);
    } else {
      alert('Thông báo: ' + data.message);
    }
  } catch (err) {
    alert('Lỗi keepalive: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = '🛡️ <strong>Giữ Phiên 48h & Wake VM</strong><div style="font-size: 10px; color: var(--text-muted); margin-top: 2px;">Gia hạn hatch_vml & VM</div>';
  }
}

function copyCreatedMemberToken() {
  const el = document.getElementById('createdMemberToken');
  if (el && el.value && navigator.clipboard) navigator.clipboard.writeText(el.value);
}

async function createMemberKey() {
  const token = document.getElementById('teamBearerToken')?.value?.trim() || '';
  const memberId = document.getElementById('newMemberId')?.value?.trim() || '';
  const role = document.getElementById('newMemberRole')?.value || 'member';
  const displayName = document.getElementById('newMemberDisplayName')?.value?.trim() || '';
  const box = document.getElementById('createdKeyBox');
  const out = document.getElementById('createdMemberToken');
  if (box) box.style.display = 'none';
  if (out) out.value = '';
  const g = await fetch('/api/team/board').then((r) => r.json());
  const expectedRevision = g.board?.version ?? g.version;
  const res = await fetch('/api/team/board', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'create_member_key', expectedRevision, memberId, role, displayName }),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) { alert(data.error || res.status); return; }
  if (out) out.value = data.token;
  if (box) box.style.display = 'block';
  await loadTeamBoard();
}
