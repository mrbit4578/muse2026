'use strict';
// The manifest is external for review, but its baseline is pinned here so that
// removing an entry from the manifest cannot silently delete a required check.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { workflowOk, ownersOk, packageOk } = require('./lib/gate-policy.cjs');
const { validateBoard } = require('./lib/board.cjs');
const BASELINE = {
  required: ['.github/CODEOWNERS', '.github/workflows/team-ci.yml', 'package.json', 'team/board.json', 'team/registry.json', 'team/board.schema.json', 'team/lib/board.cjs', 'team/lib/gate-policy.cjs', 'team/required-files.json', 'team/team-gate.cjs', 'tests/team-board.test.cjs', 'tests/team-live-validate.test.cjs', 'tests/team-secret-scan.test.cjs', 'tests/team-gate.test.cjs'],
  tests: ['tests/team-board.test.cjs', 'tests/team-live-validate.test.cjs', 'tests/team-secret-scan.test.cjs', 'tests/team-gate.test.cjs'],
  dashboard: ['team/dashboard-required.json', 'tests/team-dashboard-required.test.cjs', 'tests/team-dashboard.test.cjs', 'public/team.html'],
};
function existsFile(root, name) {
  try { return fs.lstatSync(path.join(root, name)).isFile(); } catch (_) { return false; }
}
function baseHasDashboard(root, env = process.env, git = execFileSync) {
  const event = env.GITHUB_EVENT_NAME;
  if (event !== 'pull_request' && event !== 'push') return false;
  if (!env.GITHUB_EVENT_PATH) throw new Error('base unavailable');
  let sha;
  try {
    const data = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    sha = event === 'pull_request' ? data.pull_request.base.sha : data.before;
  } catch (_) { throw new Error('base unavailable'); }
  if (event === 'push' && sha === '0'.repeat(40)) return false; // first push to the ref
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/i.test(sha)) throw new Error('base unavailable');
  try { git('git', ['cat-file', '-e', sha + '^{commit}'], { cwd: root, stdio: 'ignore' }); } catch (_) { throw new Error('base unavailable'); }
  return BASELINE.dashboard.some((p) => {
    try { git('git', ['cat-file', '-e', `${sha}:${p}`], { cwd: root, stdio: 'ignore' }); return true; } catch (_) { return false; }
  });
}
// Dashboard files are mandatory once they have ever landed in HEAD's
// history: deleting all four locally (or in a follow-up commit) must fail
// the same gate CI runs, even with no PR base to compare against. Before
// the dashboard branch merges, HEAD history has none of them, so this
// branch alone still passes. A non-git fixture simply has no history.
function historyHasDashboard(root, git = execFileSync) {
  try {
    const out = git('git', ['log', '-1', '--format=%H', 'HEAD', '--', ...BASELINE.dashboard],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return /^[a-f0-9]{40}/i.test(String(out).trim());
  } catch (_) { return false; }
}
function validate(root, env = process.env, inspectBase = baseHasDashboard,
  inspectHistory = historyHasDashboard) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, 'team/required-files.json'), 'utf8')); } catch (_) { throw new Error('required manifest missing or invalid'); }
  if (!isDeepStrictEqual(manifest, BASELINE)) throw new Error('required manifest changed');
  if (BASELINE.required.some((p) => !existsFile(root, p))) throw new Error('required file missing');
  const dashboard = BASELINE.dashboard.some((p) => existsFile(root, p))
    || inspectBase(root, env) || inspectHistory(root);
  if (dashboard && BASELINE.dashboard.some((p) => !existsFile(root, p))) throw new Error('dashboard required file missing');
  const tests = new Set(BASELINE.tests);
  if (dashboard) for (const p of BASELINE.dashboard) if (p.endsWith('.test.cjs')) tests.add(p);
  for (const name of fs.readdirSync(path.join(root, 'tests'))) if (/^team-.*\.test\.cjs$/.test(name)) tests.add('tests/' + name);
  return [...tests];
}
const REQUIRED_MARKERS = {
  'tests/team-board.test.cjs': ['validateBoard', 'confirmDone', 'round8: done history'],
  'tests/team-live-validate.test.cjs': ['validateBoard', 'validateLive', 'board.schema.json', 'round8 schema'],
  'tests/team-secret-scan.test.cjs': ['scanFile', 'SECRET_KEYS', 'cookies'],
  'tests/team-gate.test.cjs': ['preflight', 'round8 gate'],
  'tests/team-dashboard.test.cjs': ['bootDashboard', 'round8 intake'],
  'tests/team-dashboard-required.test.cjs': ['EXPECTED', 'dashboard manifest'],
};
function testFileHasActiveTests(filePath, rel) {
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch (_) { return false; }
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1');
  if (!stripped.trim()) return false;
  if (/(?:^|\n)\s*(?:test|it)\.(?:skip|todo)\s*\(/.test(stripped)) return false;
  if (/(?:^|[\n;])\s*if\s*\(\s*false\s*\)/.test(stripped)) return false;
  const activeOnly = stripped.replace(/\b(?:test|it)\s*\([^)]*,\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>\s*\{\s*\}\s*\)/g, '');
  const matches = activeOnly.match(/\b(?:test|it)\s*\(/g);
  if (!matches || matches.length === 0) return false;
  return (REQUIRED_MARKERS[rel] || []).every((marker) => stripped.includes(marker));
}
function tapOutputOk(output) {
  if (typeof output !== 'string' || !output.trim()) return false;
  const norm = output.replace(/\r\n/g, '\n');
  if (norm.includes('\r')) return false;
  if (/^Bail out!/m.test(norm)) return false;
  const plan = /^1\.\.(\d+)$/m.exec(norm);
  if (!plan || Number(plan[1]) <= 0) return false;
  const total = Number(plan[1]);
  const nums = [...norm.matchAll(/^(?:ok|not ok) (\d+)\b/gm)].map((m) => Number(m[1]));
  if (nums.length !== total || new Set(nums).size !== total) return false;
  const summary = {};
  for (const m of norm.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) summary[m[1]] = Number(m[2]);
  return summary.tests === total && summary.pass === total && summary.fail === 0
    && summary.cancelled === 0 && summary.skipped === 0 && summary.todo === 0;
}
function independentChecks(root, dashboard) {
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  const board = readJson('team/board.json');
  const registry = readJson('team/registry.json');
  readJson('team/board.schema.json');
  if (validateBoard(board).length) throw new Error('live board invalid');
  const regIds = Array.isArray(registry.agents) ? registry.agents.map((a) => a && a.id) : [];
  if (new Set(regIds).size !== regIds.length) throw new Error('duplicate registry agent');
  const projectIds = new Set((registry.projects || []).map((x) => x && x.id));
  const registryAgents = new Map((registry.agents || []).map((x) => [x && x.id, x && x.role]));
  if (!projectIds.size || [...projectIds].some((id) => !/^[a-z0-9._-]+$/.test(id || ''))
    || board.tasks.some((t) => !projectIds.has(t.project))
    || registryAgents.size !== board.agents.length
    || board.agents.some((a) => registryAgents.get(a.id) !== a.role)) {
    throw new Error('live registry invalid');
  }
  const secret = /(?:password|passwd|pwd|tokens?|api[_-]?key|secret|authorization|cookies?|session[_-]?cookie)\s*[:=]\s*['"][^'"]{6,}['"]/i;
  const scan = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(file);
      else if (entry.isFile() && secret.test(fs.readFileSync(file, 'utf8'))) throw new Error('secret-like value in team scope');
    }
  };
  scan(path.join(root, 'team'));
  scan(path.join(root, '.github'));
  if (dashboard) {
    const manifest = readJson('team/dashboard-required.json');
    if (!Array.isArray(manifest) || manifest.length !== BASELINE.dashboard.length || !BASELINE.dashboard.every((rel) => manifest.includes(rel))) throw new Error('dashboard manifest changed');
    const html = fs.readFileSync(path.join(root, 'public/team.html'), 'utf8');
    if (!html.includes('LIVE_REGISTRY_URL') || !html.includes('done history must end with lead confirmation')) {
      throw new Error('dashboard contract missing');
    }
    if (secret.test(html)) throw new Error('secret-like value in dashboard');
  }
}
function preflight(root, env = process.env) {
  const tests = validate(root, env);
  for (const t of tests) {
    if (!testFileHasActiveTests(path.join(root, t), t)) throw new Error('empty or skipped test file');
  }
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  if (!workflowOk(read('.github/workflows/team-ci.yml')) || !ownersOk(read('.github/CODEOWNERS'))
      || !packageOk(JSON.parse(read('package.json')))) throw new Error('gate policy invalid');
  independentChecks(root, tests.some((t) => t.includes('dashboard')));
  return tests;
}
if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  try {
    const mode = process.argv.slice(2);
    if (mode.length && (mode.length !== 1 || mode[0] !== '--preflight')) throw new Error('invalid gate mode');
    const tests = preflight(root);
    if (!mode.length) {
      const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...tests],
        { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      const output = String(result.stdout || '') + String(result.stderr || '');
      process.stdout.write(output);
      const summary = {};
      for (const m of output.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) summary[m[1]] = Number(m[2]);
      if (result.error || result.status !== 0 || !tapOutputOk(output)) process.exitCode = 1;
    }
  } catch (_) {
    console.error('Team gate: required files, PR base, or gate policy invalid (details withheld)');
    process.exitCode = 1;
  }
}
module.exports = { BASELINE, validate, preflight, baseHasDashboard, historyHasDashboard, tapOutputOk };
