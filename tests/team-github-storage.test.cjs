'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createGitHubBoardStore } = require('../team/lib/github-board-store.cjs');
const { createBlobBoardStore } = require('../team/lib/blob-board-store.cjs');
const teamBoardHandler = require('../api/team-board.js');

test('GitHub store: missing token throws 503 DURABLE_STORAGE_NOT_CONFIGURED', () => {
  assert.throws(
    () => createGitHubBoardStore({ token: '' }),
    (err) => err.status === 503 && err.code === 'DURABLE_STORAGE_NOT_CONFIGURED'
  );
});

test('GitHub store: read/write round-trip and CAS conflict 409', async () => {
  let stored = {
    sha: 'sha-1',
    content: Buffer.from(JSON.stringify({ version: 2, tasks: [] }), 'utf8').toString('base64'),
  };
  const fakeFetch = async (url, init = {}) => {
    if (!init.method || init.method === 'GET') {
      return { ok: true, status: 200, json: async () => stored };
    }
    const body = JSON.parse(init.body);
    if (body.sha !== stored.sha) {
      return { ok: false, status: 409, json: async () => ({ message: 'conflict' }) };
    }
    stored = { sha: 'sha-2', content: body.content };
    return { ok: true, status: 200, json: async () => ({ content: { sha: 'sha-2' } }) };
  };

  const s1 = createGitHubBoardStore({ token: 'pat-1', fetchImpl: fakeFetch });
  const s2 = createGitHubBoardStore({ token: 'pat-1', fetchImpl: fakeFetch });

  const loaded = await s1.load();
  assert.equal(loaded.board.version, 2);
  assert.equal(loaded.sha, 'sha-1');

  loaded.board.version = 3;
  const saved = await s1.save(loaded.board, loaded.sha, { action: 'ack', actor: 'muse.sro' });
  assert.equal(saved.sha, 'sha-2');

  await assert.rejects(
    () => s2.save({ version: 3 }, 'sha-1', { action: 'claim', actor: 'muse.h' }),
    (err) => err.status === 409
  );
});

test('Hashed token verification: sha256 timingSafeEqual pattern', () => {
  const secret = 'tok-secret-123';
  const expectedHash = crypto.createHash('sha256').update(secret).digest('hex');
  const gotHash = crypto.createHash('sha256').update(secret).digest('hex');
  assert.equal(crypto.timingSafeEqual(Buffer.from(expectedHash), Buffer.from(gotHash)), true);
});

test('api/team-board.js handler: POST without TEAM_BOARD_GITHUB_TOKEN returns 503 DURABLE_STORAGE_NOT_CONFIGURED; GET/POST with fake GitHub store persists', async () => {
  const prevToken = process.env.TEAM_BOARD_GITHUB_TOKEN;
  const prevPath = process.env.MUSE_TEAM_BOARD_PATH;
  delete process.env.TEAM_BOARD_GITHUB_TOKEN;
  delete process.env.MUSE_TEAM_BOARD_PATH;

  function mockRes() {
    const r = { statusCode: 200, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v; }, end(s) { this.body = s; } };
    return r;
  }

  const r503 = mockRes();
  await teamBoardHandler({ method: 'POST', headers: {} }, r503);
  assert.equal(r503.statusCode, 503);
  assert.equal(JSON.parse(r503.body).code, 'DURABLE_STORAGE_NOT_CONFIGURED');

  let putCount = 0;
  const now = Date.now();
  const initialBoard = {
    sources: ['team/board.json'],
    mode: 'live',
    connected: true,
    version: 2,
    freshUntil: now + 60_000,
    agents: [{ id: 'muse.sro', role: 'member' }, { id: 'muse.mrbit', role: 'team_lead' }, { id: 'muse.h', role: 'member' }],
    tasks: [{ id: 'T-003', title: 'T3', status: 'ready', scope: ['team/'], owner: null }, { id: 'T-005', title: 'T5', status: 'ready', scope: ['docs/'], owner: null }],
  };
  let stored = { sha: 'sha-1', content: Buffer.from(JSON.stringify(initialBoard), 'utf8').toString('base64') };
  const fakeFetch = async (url, init = {}) => {
    if (!init.method || init.method === 'GET') return { ok: true, status: 200, json: async () => stored };
    putCount += 1;
    const body = JSON.parse(init.body);
    if (body.sha !== stored.sha) return { ok: false, status: 409, json: async () => ({}) };
    stored = { sha: 'sha-2', content: body.content };
    return { ok: true, status: 200, json: async () => ({ content: { sha: 'sha-2' } }) };
  };
  const store = createGitHubBoardStore({ token: 'pat-1', fetchImpl: fakeFetch });

  const sroToken = 'sro-secret-token';
  const prevSroHash = process.env.MUSE_TEAM_SRO_TOKEN_HASH;
  process.env.MUSE_TEAM_SRO_TOKEN_HASH = crypto.createHash('sha256').update(sroToken).digest('hex');

  const rUnauth = mockRes();
  await teamBoardHandler({ method: 'POST', headers: {}, body: { action: 'ack', expectedRevision: 2, taskIds: ['T-003', 'T-005'] } }, rUnauth, { githubStore: store });
  assert.equal(rUnauth.statusCode, 401);
  assert.equal(putCount, 0);

  const rWrong = mockRes();
  await teamBoardHandler({ method: 'POST', headers: { authorization: 'Bearer wrong' }, body: { action: 'ack', expectedRevision: 2, taskIds: ['T-003', 'T-005'] } }, rWrong, { githubStore: store });
  assert.equal(rWrong.statusCode, 403);
  assert.equal(putCount, 0);

  const rMismatch = mockRes();
  await teamBoardHandler({ method: 'POST', headers: { authorization: `Bearer ${sroToken}` }, body: { action: 'ack', expectedRevision: 99, taskIds: ['T-003', 'T-005'] } }, rMismatch, { githubStore: store });
  assert.equal(rMismatch.statusCode, 409);
  assert.equal(putCount, 0);

  const rGet = mockRes();
  await teamBoardHandler({ method: 'GET', headers: {} }, rGet, { githubStore: store });
  assert.equal(rGet.statusCode, 200);
  assert.equal(JSON.parse(rGet.body).storageSha, 'sha-1');

  const rPost = mockRes();
  await teamBoardHandler({ method: 'POST', headers: { authorization: `Bearer ${sroToken}` }, body: { action: 'ack', expectedRevision: 2, taskIds: ['T-003', 'T-005'] } }, rPost, { githubStore: store });
  assert.equal(rPost.statusCode, 200);
  assert.equal(JSON.parse(rPost.body).actor, 'muse.sro');
  assert.equal(JSON.parse(rPost.body).version, 3);
  assert.equal(putCount, 1);

  if (prevSroHash !== undefined) process.env.MUSE_TEAM_SRO_TOKEN_HASH = prevSroHash;
  else delete process.env.MUSE_TEAM_SRO_TOKEN_HASH;
  if (prevToken !== undefined) process.env.TEAM_BOARD_GITHUB_TOKEN = prevToken;
  if (prevPath !== undefined) process.env.MUSE_TEAM_BOARD_PATH = prevPath;
});

test('Vercel Blob store: missing token 503, round-trip, and 412/409 CAS conflict', async () => {
  assert.throws(
    () => createBlobBoardStore({ token: '' }),
    (err) => err.status === 503 && err.code === 'DURABLE_STORAGE_NOT_CONFIGURED'
  );
  let blob = { etag: 'e1', body: { version: 2, tasks: [] } };
  const fakeFetch = async (url, init = {}) => {
    if (url.includes('?prefix=')) {
      return { ok: true, status: 200, json: async () => ({ blobs: [{ pathname: 'team/board.json', url: 'https://blob.vercel-storage.com/team/board.json', etag: blob.etag }] }) };
    }
    if (!init.method || init.method === 'GET') {
      return { ok: true, status: 200, headers: { get: () => blob.etag }, json: async () => blob.body };
    }
    if (init.headers['x-vercel-blob-access'] !== 'private') {
      return { ok: false, status: 400, json: async () => ({}) };
    }
    if (init.headers['if-match'] && init.headers['if-match'] !== blob.etag) {
      return { ok: false, status: 412, json: async () => ({}) };
    }
    blob = { etag: 'e2', body: JSON.parse(init.body) };
    return { ok: true, status: 200, json: async () => ({ etag: 'e2' }) };
  };
  const store = createBlobBoardStore({ token: 'blob-tok', fetchImpl: fakeFetch });
  const loaded = await store.load();
  assert.equal(loaded.board.version, 2);
  assert.equal(loaded.sha, 'e1');
  const saved = await store.save({ version: 3, tasks: [] }, 'e1');
  assert.equal(saved.sha, 'e2');
  await assert.rejects(() => store.save({ version: 4 }, 'e1'), (err) => err.status === 409);
});

test('api/team-board.js handler: claim -> transition -> verdict -> confirm_done E2E and negative gates', async () => {
  const now = Date.now();
  let board = {
    sources: ['team/board.json'], mode: 'live', connected: true, version: 1, freshUntil: now + 60_000,
    agents: [
      { id: 'muse.mrbit', role: 'team_lead', boardAck: { event: 'board_ack', version: 1, taskIds: ['T-005'], ackedAt: new Date(now).toISOString() } },
      { id: 'muse.h', role: 'member', boardAck: { event: 'board_ack', version: 1, taskIds: ['T-005'], ackedAt: new Date(now).toISOString() } },
      { id: 'muse.sro', role: 'member' },
    ],
    heartbeats: { 'muse.mrbit': new Date(now).toISOString(), 'muse.h': new Date(now).toISOString() },
    tasks: [{ id: 'T-005', title: 'T5', status: 'ready', scope: ['team/'], owner: null }],
  };
  const store = {
    load: async () => ({ board, sha: 's1' }),
    save: async (next) => { board = next; return { sha: 's2' }; },
  };
  const tok = { mrbit: 't-mrbit', h: 't-h', sro: 't-sro' };
  const prev = [process.env.MUSE_TEAM_MRBIT_TOKEN_HASH, process.env.MUSE_TEAM_H_TOKEN_HASH, process.env.MUSE_TEAM_SRO_TOKEN_HASH];
  process.env.MUSE_TEAM_MRBIT_TOKEN_HASH = crypto.createHash('sha256').update(tok.mrbit).digest('hex');
  process.env.MUSE_TEAM_H_TOKEN_HASH = crypto.createHash('sha256').update(tok.h).digest('hex');
  process.env.MUSE_TEAM_SRO_TOKEN_HASH = crypto.createHash('sha256').update(tok.sro).digest('hex');

  const call = async (actor, body) => {
    const res = { statusCode: 200, headers: {}, body: '', setHeader() {}, end(s) { this.body = s; } };
    await teamBoardHandler({ method: 'POST', headers: { authorization: `Bearer ${tok[actor]}` }, body }, res, { githubStore: store });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };

  assert.equal((await call('sro', { action: 'claim', expectedRevision: 1, taskId: 'T-005' })).status, 422);
  await call('sro', { action: 'ack', expectedRevision: 1, taskIds: ['T-005'] });
  assert.equal((await call('sro', { action: 'claim', expectedRevision: 2, taskId: 'T-005' })).status, 422);
  await call('sro', { action: 'heartbeat', expectedRevision: 2 });
  assert.equal((await call('sro', { action: 'claim', expectedRevision: 3, taskId: 'T-005', scope: ['team/'] })).status, 200);
  assert.equal((await call('sro', { action: 'transition', expectedRevision: 4, taskId: 'T-005', status: 'in_progress' })).status, 200);
  assert.equal((await call('sro', { action: 'transition', expectedRevision: 5, taskId: 'T-005', status: 'review', handoff: { summary: 'done', evidence: 'ok', nextStep: 'review' } })).status, 200);
  assert.equal((await call('sro', { action: 'verdict', expectedRevision: 6, taskId: 'T-005', verdict: 'approve', evidence: 'self' })).status, 422);
  assert.equal((await call('h', { action: 'verdict', expectedRevision: 6, taskId: 'T-005', verdict: 'approve', evidence: 'verified' })).status, 200);
  assert.equal((await call('mrbit', { action: 'confirm_done', expectedRevision: 7, taskId: 'T-005' })).status, 200);
  assert.equal(board.tasks[0].status, 'done');

  [process.env.MUSE_TEAM_MRBIT_TOKEN_HASH, process.env.MUSE_TEAM_H_TOKEN_HASH, process.env.MUSE_TEAM_SRO_TOKEN_HASH] = prev;
});

test('api/team-board.js handler: create_member_key by lead creates/rotates key, non-lead 403, invalid id 400, GET has no secret', async () => {
  const now = Date.now();
  let board = {
    sources: ['team/board.json'], mode: 'live', connected: true, version: 1, freshUntil: now + 60_000,
    agents: [{ id: 'muse.mrbit', role: 'team_lead' }, { id: 'muse.h', role: 'member' }, { id: 'muse.sro', role: 'member' }],
    tasks: [],
  };
  let hashes = {};
  const store = {
    load: async () => ({ board, sha: 's1' }),
    save: async (next) => { board = next; return { sha: 's2' }; },
    loadHashes: async () => hashes,
    saveHashes: async (next) => { hashes = next; },
  };
  const leadTok = 'lead-tok', hTok = 'h-tok';
  const prev = [process.env.MUSE_TEAM_MRBIT_TOKEN_HASH, process.env.MUSE_TEAM_H_TOKEN_HASH];
  process.env.MUSE_TEAM_MRBIT_TOKEN_HASH = crypto.createHash('sha256').update(leadTok).digest('hex');
  process.env.MUSE_TEAM_H_TOKEN_HASH = crypto.createHash('sha256').update(hTok).digest('hex');

  const call = async (token, body) => {
    const res = { statusCode: 200, headers: {}, body: '', setHeader() {}, end(s) { this.body = s; } };
    await teamBoardHandler({ method: 'POST', headers: { authorization: `Bearer ${token}` }, body }, res, { githubStore: store });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };

  assert.equal((await call(hTok, { action: 'create_member_key', expectedRevision: 1, memberId: 'muse.new', role: 'member' })).status, 403);
  assert.equal((await call(leadTok, { action: 'create_member_key', expectedRevision: 1, memberId: 'bad_id', role: 'member' })).status, 400);

  const created = await call(leadTok, { action: 'create_member_key', expectedRevision: 1, memberId: 'muse.new', role: 'reviewer' });
  assert.equal(created.status, 200);
  assert.equal(created.body.memberId, 'muse.new');
  assert.ok(created.body.token && created.body.token.length >= 32);

  const hb = await call(created.body.token, { action: 'heartbeat', expectedRevision: 2 });
  assert.equal(hb.status, 200);

  const rotated = await call(leadTok, { action: 'create_member_key', expectedRevision: 3, memberId: 'muse.new', role: 'member' });
  assert.equal(rotated.status, 200);
  assert.equal((await call(created.body.token, { action: 'heartbeat', expectedRevision: 4 })).status, 403);
  assert.equal(JSON.stringify(board).includes(rotated.body.token), false);

  const hbTrim = await call(`${rotated.body.token}\n`, { action: 'heartbeat', expectedRevision: 4 });
  assert.equal(hbTrim.status, 200);

  [process.env.MUSE_TEAM_MRBIT_TOKEN_HASH, process.env.MUSE_TEAM_H_TOKEN_HASH] = prev;
});
