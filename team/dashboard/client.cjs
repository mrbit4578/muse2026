'use strict';
/**
 * Thin Dashboard Browser Client (Requirements 2, 4, 5 / I5, I6, I7).
 * Consumes the shared contract module directly — zero private copies of
 * strict JSON parsing, RFC3339 parsing, scope canonicalization/overlap,
 * transition/history replay rules, secret scanning, or supervision alerts.
 */

const contract = require('../contract/index.cjs');
const EXAMPLE_BOARD = require('__example_board__');

const STATUSES = contract.DASHBOARD_STATUS_ORDER;
const LIVE_BOARD_URL = 'https://raw.githubusercontent.com/mrbit4578/muse2026/main/team/board.json';
const LIVE_REGISTRY_URL = 'https://raw.githubusercontent.com/mrbit4578/muse2026/main/team/registry.json';
const AUTO_REFRESH_MS = 60000;
const REFRESH_COALESCE_MS = 1000;
const TICK_MS = 5000;
const STALE_AFTER_MS = 90000;

let sourceMode = 'example'; // live | stale | example | custom | error
let lastLiveBoard = null;
let lastLiveAt = null;
let lastFetchFailed = false;
let currentBoard = null;
let textareaDirty = false;
let fetchGeneration = 0;

const dataSourceBadge = document.getElementById('data-source-badge');
const statusSummaryEl = document.getElementById('status-summary');
const alertsListEl = document.getElementById('alerts-list');
const agentsListEl = document.getElementById('agents-list');
const tasksListEl = document.getElementById('tasks-list');
const jsonInputEl = document.getElementById('board-json-input');
const loadBtn = document.getElementById('load-board-btn');
const resetBtn = document.getElementById('reset-board-btn');
const lastUpdatedEl = document.getElementById('last-updated');
const errorEl = document.getElementById('loader-error');

function clearEl(el) {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function validateDashboardIntake(board) {
  if (contract.scanJsonValue(board)) {
    return ['secret-like value rejected (content withheld)'];
  }
  const struct = contract.compiled.validateBoardStruct(board, { requireCanonicalScope: true });
  const errors = contract.validateBoard(board, Date.now(), {
    requireVersion: true,
    requireCanonicalScope: true,
    requireRootHistory: true,
    allowActiveScopeConflicts: true,
  });
  if (!struct.ok && errors.length === 0) {
    return ['compiled contract violation: ' + struct.code + ' at ' + struct.field];
  }
  return errors;
}

async function readResponseStrictJson(res) {
  if (typeof res.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    const tag = Object.prototype.toString.call(ab);
    if (ArrayBuffer.isView(ab)) {
      return contract.parseJsonStrict(new Uint8Array(ab.buffer, ab.byteOffset, ab.byteLength));
    }
    if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') {
      return contract.parseJsonStrict(new Uint8Array(ab));
    }
    throw new contract.ContractError('INVALID_RESPONSE_BODY', 'strict_json', '$', 'Fetch response arrayBuffer returned invalid value');
  }
  if (typeof res.text === 'function') {
    const rawText = await res.text();
    return contract.parseJsonStrict(rawText);
  }
  throw new contract.ContractError('INVALID_RESPONSE_BODY', 'strict_json', '$', 'Fetch response missing readable body');
}

function renderBoard(board, mode) {
  try {
    contract.requireExactlyOneLead(board && board.agents, 'board.agents');
  } catch (_err) {
    showError('Invalid board rejected (exactly one team_lead required). Previous data kept.');
    return false;
  }
  sourceMode = mode;
  currentBoard = board;
  const nowMs = Date.now();
  const agents = Array.isArray(board.agents) ? board.agents : [];
  const tasks = Array.isArray(board.tasks) ? board.tasks : [];

  const liveAgeMs = lastLiveAt ? Math.max(0, nowMs - lastLiveAt) : null;
  const staleByAge = (mode === 'live' || mode === 'stale') && liveAgeMs !== null && liveAgeMs > STALE_AFTER_MS;
  const effectiveMode = staleByAge ? 'stale' : (mode === 'stale' ? 'live' : mode);
  dataSourceBadge.className = effectiveMode === 'live' ? 'badge badge-live-data' : 'badge badge-example';
  dataSourceBadge.textContent = effectiveMode === 'live'
    ? 'Live Data (team/board.json)' + (lastFetchFailed ? ' — refresh failed, showing last good snapshot' : '')
    : effectiveMode === 'stale'
      ? 'Live Data STALE (team/board.json) — data older than ' + Math.round(STALE_AFTER_MS / 1000) + 's' + (lastFetchFailed ? ', refresh failed' : '')
      : effectiveMode === 'custom'
        ? 'Custom Data (pasted JSON)'
        : effectiveMode === 'error'
          ? 'Live board unavailable — refresh failed, no live snapshot (showing example)'
          : 'Example Data (team/board.example.json) — live board unavailable';

  if (lastUpdatedEl) {
    lastUpdatedEl.textContent = (effectiveMode === 'live' || effectiveMode === 'stale') && lastLiveAt
      ? 'updated ' + new Date(lastLiveAt).toLocaleTimeString() + ' · age ' + Math.max(0, Math.round(liveAgeMs / 1000)) + 's · auto-refresh 60s'
      : (effectiveMode === 'custom' ? 'custom data — auto-refresh paused' : 'retrying live every 60s');
  }

  clearEl(statusSummaryEl);
  const counts = {};
  for (const s of STATUSES) counts[s] = 0;
  for (const t of tasks) {
    if (t && typeof t.status === 'string' && Object.prototype.hasOwnProperty.call(counts, t.status)) {
      counts[t.status] += 1;
    }
  }
  for (const s of STATUSES) {
    const card = makeEl('div', 'stat-card');
    card.appendChild(makeEl('div', 'stat-label', s));
    card.appendChild(makeEl('div', 'stat-value', counts[s]));
    statusSummaryEl.appendChild(card);
  }

  clearEl(alertsListEl);
  const alerts = contract.computeSupervisionAlerts(board, nowMs);
  if (alerts.length === 0) {
    alertsListEl.appendChild(makeEl('li', 'alert-item alert-ok', 'No supervision alerts.'));
  } else {
    for (const a of alerts) {
      const cls = a.level === 'danger' ? 'alert-item alert-danger' : 'alert-item alert-warn';
      alertsListEl.appendChild(makeEl('li', cls, a.text));
    }
  }

  clearEl(agentsListEl);
  if (agents.length === 0) {
    agentsListEl.appendChild(makeEl('div', 'badge badge-muted', 'No agents defined'));
  } else {
    for (const ag of agents) {
      const pill = makeEl('div', 'agent-pill');
      pill.appendChild(makeEl('span', 'mono', ag && ag.id ? ag.id : '(unknown)'));
      const role = ag && ag.role ? ag.role : 'unknown';
      const roleCls = role === 'team_lead' ? 'badge badge-lead' : 'badge badge-member';
      pill.appendChild(makeEl('span', roleCls, role));
      agentsListEl.appendChild(pill);
    }
  }

  clearEl(tasksListEl);
  if (tasks.length === 0) {
    tasksListEl.appendChild(makeEl('div', 'card', 'No tasks on board.'));
  } else {
    for (const t of tasks) {
      if (!t || typeof t !== 'object') continue;
      const card = makeEl('article', 'task-card');

      const head = makeEl('div', 'task-head');
      head.appendChild(makeEl('span', 'mono', t.id || '(no-id)'));
      const statusCls = t.status === 'done'
        ? 'badge badge-ok'
        : t.status === 'blocked'
          ? 'badge badge-danger'
          : 'badge';
      head.appendChild(makeEl('span', statusCls, t.status || 'unknown'));
      card.appendChild(head);

      card.appendChild(makeEl('h3', 'task-title', t.title || '(untitled)'));

      const meta = makeEl('div', 'task-meta');
      meta.appendChild(makeEl('span', 'badge badge-muted', 'project: ' + (t.project || 'none')));
      const ownerLabel = t.owner === null || t.owner === undefined ? 'unclaimed' : t.owner;
      meta.appendChild(makeEl('span', t.owner ? 'badge badge-member' : 'badge badge-warn', 'owner: ' + ownerLabel));
      const lease = contract.getLeaseState(t, nowMs);
      const leaseCls = t.status === 'review'
        ? 'badge badge-warn'
        : lease.state === 'live'
          ? 'badge badge-ok'
          : lease.state === 'expiring'
            ? 'badge badge-warn'
            : t.status === 'blocked' && (lease.state === 'expired' || lease.state === 'none')
              ? 'badge badge-warn'
              : t.status === 'in_progress' && lease.state === 'expired'
                ? 'badge badge-warn'
                : (lease.state === 'expired' || lease.state === 'invalid')
                  ? 'badge badge-danger'
                  : 'badge badge-muted';
      meta.appendChild(makeEl('span', leaseCls, t.status === 'review'
        ? 'lease: awaiting lead'
        : t.status === 'blocked' && lease.state === 'none'
          ? 'lease: none — scope not reserved'
          : t.status === 'in_progress' && lease.state === 'expired'
            ? 'lease: overdue'
            : lease.label));
      const historyCount = Array.isArray(t.history) ? t.history.length : 0;
      meta.appendChild(makeEl('span', 'badge badge-muted', 'history: ' + historyCount));
      card.appendChild(meta);

      const scopeWrap = makeEl('div');
      scopeWrap.appendChild(makeEl('div', 'task-block-label', 'Scope'));
      const scopeChips = makeEl('div', 'chip-list');
      const scopeList = Array.isArray(t.scope) ? t.scope : [];
      if (scopeList.length === 0) {
        scopeChips.appendChild(makeEl('span', 'chip', '(empty)'));
      } else {
        for (const s of scopeList) {
          scopeChips.appendChild(makeEl('span', 'chip', s));
        }
      }
      scopeWrap.appendChild(scopeChips);
      card.appendChild(scopeWrap);

      if (Array.isArray(t.acceptance) && t.acceptance.length > 0) {
        const accWrap = makeEl('div');
        accWrap.appendChild(makeEl('div', 'task-block-label', 'Acceptance'));
        const ul = makeEl('ul', 'plain-list');
        for (const item of t.acceptance) {
          ul.appendChild(makeEl('li', null, item));
        }
        accWrap.appendChild(ul);
        card.appendChild(accWrap);
      }

      if (t.handoff && typeof t.handoff === 'object') {
        const hoWrap = makeEl('div', 'handoff-box');
        hoWrap.appendChild(makeEl('div', 'task-block-label', 'Handoff / Evidence'));
        if (t.handoff.summary) hoWrap.appendChild(makeEl('div', null, 'Summary: ' + t.handoff.summary));
        if (t.handoff.evidence) hoWrap.appendChild(makeEl('div', null, 'Evidence: ' + t.handoff.evidence));
        if (t.handoff.nextStep) hoWrap.appendChild(makeEl('div', null, 'Next: ' + t.handoff.nextStep));
        card.appendChild(hoWrap);
      }

      tasksListEl.appendChild(card);
    }
  }
}

function showError(msg) {
  errorEl.textContent = msg;
  errorEl.classList.remove('hidden');
}

function clearError() {
  errorEl.textContent = '';
  errorEl.classList.add('hidden');
}

loadBtn.addEventListener('click', function () {
  clearError();
  const rawInput = jsonInputEl.value;
  if (typeof rawInput === 'string') {
    const afterAsciiWs = rawInput.replace(/^[ \t\r\n]+/, '');
    if (afterAsciiWs.length > 0 && afterAsciiWs.charCodeAt(0) === 0xFEFF) {
      showError('Invalid board rejected (strict JSON: INVALID_ENCODING_BOM). Previous data kept.');
      return;
    }
    if (!rawInput.trim()) {
      showError('Please paste a board JSON object before loading.');
      return;
    }
  } else if (!(rawInput instanceof Uint8Array)) {
    showError('Invalid board rejected (strict JSON: INVALID_INPUT_TYPE). Previous data kept.');
    return;
  }
  let parsed;
  try {
    parsed = contract.parseJsonStrict(rawInput);
  } catch (err) {
    const code = err && typeof err.code === 'string' ? err.code : 'PARSE_ERROR';
    showError('Invalid board rejected (strict JSON: ' + code + '). Previous data kept.');
    return;
  }
  const intakeErrors = validateDashboardIntake(parsed);
  if (intakeErrors.length > 0) {
    showError('Invalid board rejected (' + intakeErrors.join('; ') + '). Previous data kept.');
    return;
  }
  fetchGeneration += 1;
  cancelInFlight();
  textareaDirty = false;
  renderBoard(parsed, 'custom');
});

let liveFetchInFlight = false;
let liveRetryPending = false;
let activeController = null;
let lastFetchStartedAt = -Infinity;

function cancelInFlight() {
  liveRetryPending = false;
  if (activeController) {
    try { activeController.abort(); } catch (_e) { /* already settled */ }
    activeController = null;
  }
}

function writeTextarea(board) {
  if (!textareaDirty) jsonInputEl.value = contract.canonicalJson(board, 2);
}

function refreshLive() {
  if (document.hidden || sourceMode === 'custom' || liveFetchInFlight) return;
  const sinceStart = Date.now() - lastFetchStartedAt;
  if (sinceStart >= 0 && sinceStart < REFRESH_COALESCE_MS) return;
  loadLiveOrFallback();
}

async function loadLiveOrFallback() {
  if (sourceMode === 'custom') return;
  if (liveFetchInFlight) { liveRetryPending = true; return; }
  const generation = fetchGeneration;
  lastFetchStartedAt = Date.now();
  liveFetchInFlight = true;
  clearError();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  activeController = controller;
  const timer = controller ? setTimeout(function () { controller.abort(); }, 8000) : null;
  try {
    const [res, regRes] = await Promise.all([
      fetch(LIVE_BOARD_URL, { cache: 'no-store', signal: controller ? controller.signal : undefined }),
      fetch(LIVE_REGISTRY_URL, { cache: 'no-store', signal: controller ? controller.signal : undefined }),
    ]);
    if (!res.ok || !regRes.ok) throw new Error('HTTP status error');
    const parsed = await readResponseStrictJson(res);
    const registry = await readResponseStrictJson(regRes);
    const pairFailure = contract.validateLivePair(parsed, registry, Date.now(), {
      requireRootHistory: true,
      allowActiveScopeConflicts: true,
    });
    if (pairFailure !== null) throw new Error('Contract mismatch');
    if (generation !== fetchGeneration || sourceMode === 'custom') return;
    lastLiveBoard = parsed;
    lastLiveAt = Date.now();
    lastFetchFailed = false;
    writeTextarea(parsed);
    renderBoard(parsed, 'live');
    return;
  } catch (_err) {
    if (generation !== fetchGeneration || sourceMode === 'custom') return;
    lastFetchFailed = true;
    if (_err && _err.category === 'strict_json' && typeof _err.code === 'string') {
      showError('Invalid board rejected (strict JSON: ' + _err.code + '). Previous data kept.');
    }
    if (lastLiveBoard && lastLiveAt) {
      if (!textareaDirty) jsonInputEl.value = contract.canonicalJson(lastLiveBoard, 2);
      renderBoard(lastLiveBoard, 'stale');
      return;
    }
    if (!textareaDirty) jsonInputEl.value = contract.canonicalJson(EXAMPLE_BOARD, 2);
    renderBoard(EXAMPLE_BOARD, 'error');
  } finally {
    if (timer) clearTimeout(timer);
    liveFetchInFlight = false;
    if (activeController === controller) activeController = null;
    const retry = liveRetryPending;
    liveRetryPending = false;
    if (retry && sourceMode !== 'custom') loadLiveOrFallback();
  }
}

jsonInputEl.addEventListener('input', function () { textareaDirty = true; });

resetBtn.addEventListener('click', function () {
  fetchGeneration += 1;
  cancelInFlight();
  textareaDirty = false;
  clearError();
  if (lastLiveBoard && lastLiveAt) {
    jsonInputEl.value = contract.canonicalJson(lastLiveBoard, 2);
    renderBoard(lastLiveBoard, 'stale');
  } else {
    jsonInputEl.value = contract.canonicalJson(EXAMPLE_BOARD, 2);
    renderBoard(EXAMPLE_BOARD, 'error');
  }
  loadLiveOrFallback();
});

document.addEventListener('visibilitychange', function () {
  if (document.hidden || sourceMode === 'custom') return;
  if (currentBoard) renderBoard(currentBoard, sourceMode);
  refreshLive();
});

renderBoard(EXAMPLE_BOARD, 'example');
loadLiveOrFallback();
setInterval(refreshLive, AUTO_REFRESH_MS);
setInterval(function () {
  if (currentBoard) renderBoard(currentBoard, sourceMode);
}, TICK_MS);
