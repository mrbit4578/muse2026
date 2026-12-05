// Durable account pool for the standalone router service.
// Accounts (including session cookies) are stored as JSON under DATA_DIR so a
// process restart on a VPS does not lose them. No secrets are logged.
'use strict';

const fs = require('fs');
const path = require('path');

const FILE_NAME = 'accounts.json';
let loaded = false;

function dataDir() {
  return process.env.DATA_DIR || path.join(process.cwd(), 'data');
}

function storePath() {
  return path.join(dataDir(), FILE_NAME);
}

function accountsMap() {
  if (!global.__MUSE_ACCOUNTS) {
    global.__MUSE_ACCOUNTS = new Map();
  }
  return global.__MUSE_ACCOUNTS;
}

// Load accounts.json once per process and register each record under both its
// id and its API key, matching how the API handlers look accounts up.
function hydrate() {
  const accounts = accountsMap();
  if (loaded) return accounts;
  loaded = true;

  try {
    const raw = fs.readFileSync(storePath(), 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed.accounts;
    if (!Array.isArray(list)) {
      throw new Error('accounts.json không chứa mảng accounts');
    }

    let restored = 0;
    for (const account of list) {
      if (!account || !account.apiKey) continue;
      accounts.set(account.apiKey, account);
      if (account.id) accounts.set(account.id, account);
      restored += 1;
    }
    console.log(`[accounts] restored ${restored} account(s) from ${storePath()}`);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`[accounts] cannot load ${storePath()}: ${err.message}`);
    }
  }

  return accounts;
}

// Atomic write: same-directory temp file, then rename over the old one.
function persist() {
  const accounts = accountsMap();
  const seen = new Set();
  const list = [];
  for (const account of accounts.values()) {
    if (seen.has(account)) continue;
    seen.add(account);
    list.push(account);
  }

  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const target = storePath();
  const tmp = `${target}.${process.pid}.tmp`;
  const payload = JSON.stringify({
    version: 1,
    savedAt: new Date().toISOString(),
    accounts: list
  }, null, 2);

  fs.writeFileSync(tmp, payload, { mode: 0o600 });
  fs.renameSync(tmp, target);
  return list.length;
}

function persistQuietly() {
  try {
    return persist();
  } catch (err) {
    console.error(`[accounts] cannot persist ${storePath()}: ${err.message}`);
    return -1;
  }
}

module.exports = {
  dataDir,
  hydrate,
  persist,
  persistQuietly,
  storePath
};
