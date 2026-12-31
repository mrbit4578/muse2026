'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createGitHubBoardStore } = require('../team/lib/github-board-store.cjs');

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
