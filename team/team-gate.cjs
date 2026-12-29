'use strict';
/**
 * Thin Local & CI Team Gate Wrapper (Requirements 2 & 7 / I7).
 * Stages the trusted harness into a read-only out-of-tree temporary directory
 * outside the candidate workspace, executes `trusted-harness/run-harness.cjs`
 * to emit strict-JSON NDJSON structured events, and verifies the event stream
 * via `trusted-harness/verify-events.cjs`.
 *
 * Retires all private copies of secret regexes, board/registry checks, and
 * TAP parsers in favor of the shared contract & trusted harness.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const policy = require('./lib/gate-policy.cjs');

const TRUSTED_STAGE_PATHS = Object.freeze([
  'trusted-harness',
  'team/contract',
  'team/codegen',
  'team/dashboard',
  'team/golden',
  'team/oracle',
  'team/lib/gate-policy.cjs',
  'team/required-files.json',
  'team/dashboard-required.json',
]);

function copyRecursive(src, dst) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    throw new Error('SYMLINK_IN_TRUSTED_STAGE');
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src).sort()) {
      copyRecursive(path.join(src, name), path.join(dst, name));
    }
  } else if (st.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function setWritableRecursive(target, writable) {
  if (!fs.existsSync(target)) return;
  const st = fs.lstatSync(target);
  if (st.isSymbolicLink()) return;
  if (writable && st.isDirectory()) {
    try { fs.chmodSync(target, 0o755); } catch (_) { /* ignore */ }
  }
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(target)) {
      setWritableRecursive(path.join(target, name), writable);
    }
  }
  try {
    fs.chmodSync(target, st.isDirectory() ? (writable ? 0o755 : 0o555) : (writable ? 0o644 : 0o444));
  } catch (_) { /* ignore */ }
}

function stageTrustedHarness(sourceRoot) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-trusted-harness-'));
  const trustedDir = path.join(dir, 'trusted');
  fs.mkdirSync(trustedDir, { recursive: true });
  for (const rel of TRUSTED_STAGE_PATHS) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new Error('MISSING_TRUSTED_STAGE_FILE');
    }
    copyRecursive(src, path.join(trustedDir, rel));
  }
  setWritableRecursive(trustedDir, false);
  return {
    containerDir: dir,
    trustedDir,
    eventsPath: path.join(dir, 'events.ndjson'),
    cleanup() {
      setWritableRecursive(dir, true);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function resolveCandidateSha(candidateRoot) {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: candidateRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[a-f0-9]{40}$/i.test(out)) return out.toLowerCase();
  } catch (_) { /* non-git fixture fallback */ }
  return '0'.repeat(40);
}

function runOutOfTreeGate(candidateRoot, options) {
  const opts = options || {};
  const mode = opts.mode || 'full';
  const trustedSourceRoot = opts.trustedSourceRoot || candidateRoot;
  const headSha = opts.headSha || resolveCandidateSha(candidateRoot);
  const harnessSource = opts.harnessSource || 'trusted_out_of_tree';

  const staged = stageTrustedHarness(trustedSourceRoot);
  try {
    const runRes = spawnSync(
      process.execPath,
      [
        path.join(staged.trustedDir, 'trusted-harness', 'run-harness.cjs'),
        '--mode', mode,
        '--candidate', candidateRoot,
        '--head-sha', headSha,
        '--harness-source', harnessSource,
        '--events', staged.eventsPath,
      ],
      {
        cwd: staged.trustedDir,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...(opts.env || {}) },
      },
    );

    const verifyRes = spawnSync(
      process.execPath,
      [
        path.join(staged.trustedDir, 'trusted-harness', 'verify-events.cjs'),
        '--mode', mode,
        '--events', staged.eventsPath,
        '--expected-head-sha', headSha,
      ],
      {
        cwd: staged.trustedDir,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, ...(opts.env || {}) },
      },
    );

    const eventsRaw = fs.existsSync(staged.eventsPath)
      ? fs.readFileSync(staged.eventsPath, 'utf8')
      : '';

    const ok =
      !runRes.error &&
      runRes.status === 0 &&
      !verifyRes.error &&
      verifyRes.status === 0;

    return {
      ok,
      mode,
      headSha,
      runStatus: runRes.status,
      verifyStatus: verifyRes.status,
      eventsRaw,
      verifyStdout: verifyRes.stdout || '',
      verifyStderr: verifyRes.stderr || '',
    };
  } finally {
    staged.cleanup();
  }
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const args = process.argv.slice(2);
  if (args.length > 0 && !(args.length === 1 && args[0] === '--preflight')) {
    console.error('Team gate: invalid mode');
    process.exit(1);
  }
  const mode = args[0] === '--preflight' ? 'preflight' : 'full';
  try {
    const res = runOutOfTreeGate(root, { mode });
    if (!res.ok) {
      console.error('Team gate failed: authoritative out-of-tree harness or structured-event verification rejected candidate');
      process.exit(1);
    }
    process.stdout.write(res.verifyStdout);
  } catch (_) {
    console.error('Team gate failed: required files or trusted staging unavailable (details withheld)');
    process.exit(1);
  }
}

module.exports = {
  BASELINE: policy.BASELINE,
  tapOutputOk: policy.tapOutputOk,
  stageTrustedHarness,
  runOutOfTreeGate,
};
