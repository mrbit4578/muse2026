'use strict';
const fs = require('node:fs');
const path = require('node:path');

function createBlobBoardStore(options = {}) {
  const token = options.token ?? process.env.BLOB_READ_WRITE_TOKEN;
  const pathname = options.pathname || 'team/board.json';
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const seedPath = options.seedPath || path.join(__dirname, '..', 'board.json');

  if (!token) {
    const err = new Error('BLOB_READ_WRITE_TOKEN is not configured');
    err.status = 503;
    err.code = 'DURABLE_STORAGE_NOT_CONFIGURED';
    throw err;
  }

  const apiBase = 'https://blob.vercel-storage.com';
  const authHeader = { Authorization: `Bearer ${token}` };

  async function load() {
    const listRes = await fetchImpl(`${apiBase}?prefix=${encodeURIComponent(pathname)}&limit=1`, { headers: authHeader });
    if (!listRes.ok) {
      const err = new Error(`Vercel Blob list failed: HTTP ${listRes.status}`);
      err.status = 502;
      throw err;
    }
    const listData = await listRes.json();
    const item = Array.isArray(listData.blobs) ? listData.blobs.find((b) => b.pathname === pathname) : null;
    if (!item) {
      const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
      return { board: seed, sha: null };
    }
    const getRes = await fetchImpl(item.url, { headers: authHeader });
    if (!getRes.ok) {
      const err = new Error(`Vercel Blob GET failed: HTTP ${getRes.status}`);
      err.status = 502;
      throw err;
    }
    const etag = getRes.headers?.get ? getRes.headers.get('etag') : null;
    const board = await getRes.json();
    return { board, sha: etag || item.etag || null };
  }

  async function save(board, expectedSha) {
    const headers = {
      ...authHeader,
      'x-vercel-blob-access': 'private',
      'x-content-type': 'application/json',
      'content-type': 'application/json',
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
    };
    if (expectedSha) headers['if-match'] = expectedSha;
    const res = await fetchImpl(`${apiBase}/${pathname}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(board, null, 2) + '\n',
    });
    if (res.status === 409 || res.status === 412) {
      const err = new Error('Vercel Blob CAS conflict: board.json changed concurrently');
      err.status = 409;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`Vercel Blob PUT failed: HTTP ${res.status}`);
      err.status = 502;
      throw err;
    }
    const data = await res.json();
    return { sha: data.etag || null };
  }

  async function loadHashes() {
    const listRes = await fetchImpl(`${apiBase}?prefix=${encodeURIComponent('team/member-hashes.json')}&limit=1`, { headers: authHeader });
    if (!listRes.ok) return {};
    const listData = await listRes.json();
    const item = Array.isArray(listData.blobs) ? listData.blobs.find((b) => b.pathname === 'team/member-hashes.json') : null;
    if (!item) return {};
    const getRes = await fetchImpl(item.url, { headers: authHeader });
    return getRes.ok ? await getRes.json() : {};
  }

  async function saveHashes(hashes) {
    const res = await fetchImpl(`${apiBase}/team/member-hashes.json`, {
      method: 'PUT',
      headers: { ...authHeader, 'x-vercel-blob-access': 'private', 'x-content-type': 'application/json', 'content-type': 'application/json', 'x-add-random-suffix': '0', 'x-allow-overwrite': '1' },
      body: JSON.stringify(hashes, null, 2) + '\n',
    });
    if (!res.ok) throw Object.assign(new Error(`Vercel Blob hashes PUT failed: HTTP ${res.status}`), { status: 502 });
  }

  return { load, save, loadHashes, saveHashes };
}

module.exports = { createBlobBoardStore };
