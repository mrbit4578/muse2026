'use strict';

function createGitHubBoardStore(options = {}) {
  const token = options.token ?? process.env.TEAM_BOARD_GITHUB_TOKEN;
  const repo = options.repo || process.env.TEAM_BOARD_GITHUB_REPO || 'mrbit4578/muse2026';
  const branch = options.branch || process.env.TEAM_BOARD_GITHUB_BRANCH || 'main';
  const filePath = options.path || process.env.TEAM_BOARD_GITHUB_PATH || 'team/board.json';
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  if (!token) {
    const err = new Error('TEAM_BOARD_GITHUB_TOKEN is not configured');
    err.status = 503;
    err.code = 'DURABLE_STORAGE_NOT_CONFIGURED';
    throw err;
  }

  const baseUrl = `https://api.github.com/repos/${repo}/contents/${filePath}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'muse2026-team-board',
  };

  async function load() {
    const res = await fetchImpl(`${baseUrl}?ref=${encodeURIComponent(branch)}`, { headers });
    if (!res.ok) {
      const err = new Error(`GitHub Contents GET failed: HTTP ${res.status}`);
      err.status = res.status === 404 ? 404 : 502;
      throw err;
    }
    const data = await res.json();
    const raw = Buffer.from(String(data.content || '').replace(/\n/g, ''), 'base64').toString('utf8');
    return { board: JSON.parse(raw), sha: data.sha };
  }

  async function save(board, expectedSha, meta = {}) {
    const message = `team(board): ${meta.action || 'update'} ${meta.taskId || ''} by ${meta.actor || 'unknown'} rev ${board.version ?? ''}`.replace(/\s+/g, ' ').trim();
    const content = Buffer.from(JSON.stringify(board, null, 2) + '\n', 'utf8').toString('base64');
    const res = await fetchImpl(baseUrl, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, content, sha: expectedSha, branch }),
    });
    if (res.status === 409 || res.status === 422) {
      const err = new Error('GitHub CAS conflict: board.json changed concurrently');
      err.status = 409;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`GitHub Contents PUT failed: HTTP ${res.status}`);
      err.status = 502;
      throw err;
    }
    const data = await res.json();
    return { sha: data.content?.sha || null };
  }

  return { load, save };
}

module.exports = { createGitHubBoardStore };
