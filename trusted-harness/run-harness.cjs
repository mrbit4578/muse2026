'use strict';
/**
 * Independent Authoritative Out-of-Tree Trusted Harness (P1-1 / Requirement 7 / I1–I7).
 *
 * Security invariants enforced by this runner:
 *  1. Must run from a TRUSTED_ROOT directory outside `candidateDir`.
 *  2. Hard-blocks Node's `Module._load` AND `Module.prototype.require` from
 *     ever importing any module inside `candidateDir` into this verdict process,
 *     and locks both properties non-writable/non-configurable.
 *  3. Reads candidate artifacts as untrusted bytes (`fs.readFileSync`) or spawns
 *     isolated child processes (`candidate-worker.cjs`, `node --test`).
 *  4. Executes the property oracle (`team/oracle/property-oracle.cjs`) STRICTLY
 *     inside this trusted parent process over plain, strict-JSON, schema-checked,
 *     size/depth-bounded, seq+nonce-framed data-only IPC. Never passes
 *     `trustedOraclePath` or any trusted path to the candidate child.
 *  5. Emits strict-JSON, schema-validated NDJSON events (`check_result` +
 *     `run_summary`) verified independently by `verify-events.cjs`.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

const TRUSTED_ROOT = path.resolve(__dirname, '..');
const IPC_MAX_BYTES = 1048576;
const IPC_MAX_DEPTH = 32;
const IPC_ALLOWED_ENVELOPE_KEYS = new Set(['seq', 'nonce', 'ok', 'result', 'error']);
const IPC_ALLOWED_ERROR_KEYS = new Set(['code', 'message']);

function parseArgs(argv) {
  const out = {
    mode: 'full',
    candidate: null,
    headSha: null,
    events: null,
    harnessSource: 'trusted_out_of_tree',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--mode' && argv[i + 1]) { out.mode = argv[++i]; }
    else if (a === '--candidate' && argv[i + 1]) { out.candidate = argv[++i]; }
    else if (a === '--head-sha' && argv[i + 1]) { out.headSha = argv[++i]; }
    else if (a === '--events' && argv[i + 1]) { out.events = argv[++i]; }
    else if (a === '--harness-source' && argv[i + 1]) { out.harnessSource = argv[++i]; }
    else throw new Error('Unknown or incomplete harness argument');
  }
  return out;
}

let importBlockInstalled = false;
function installCandidateImportBlock(candidateRoot) {
  const normCand = path.resolve(candidateRoot);
  if (TRUSTED_ROOT === normCand || TRUSTED_ROOT.startsWith(normCand + path.sep)) {
    throw new Error('Trusted harness must run from an isolated directory outside candidateRoot');
  }
  if (importBlockInstalled) return;
  const origLoad = Module._load;
  const origRequire = Module.prototype.require;

  function assertNotCandidate(request, parent, isMain) {
    let resolved = null;
    try {
      resolved = Module._resolveFilename(request, parent, isMain);
    } catch (_) {
      resolved = null;
    }
    if (typeof resolved === 'string') {
      const abs = path.resolve(resolved);
      if (abs === normCand || abs.startsWith(normCand + path.sep)) {
        throw new Error('SECURITY_VIOLATION: trusted harness blocked import from candidate tree');
      }
    }
  }

  const guardedLoad = function guardedLoad(request, parent, isMain) {
    assertNotCandidate(request, parent, isMain);
    return origLoad.apply(this, arguments);
  };

  const guardedRequire = function guardedRequire(request) {
    assertNotCandidate(request, this, false);
    return origRequire.apply(this, arguments);
  };

  Object.defineProperty(Module, '_load', {
    value: guardedLoad,
    writable: false,
    configurable: false,
    enumerable: true,
  });
  Object.defineProperty(Module.prototype, 'require', {
    value: guardedRequire,
    writable: false,
    configurable: false,
    enumerable: true,
  });
  importBlockInstalled = true;
}

// Load trusted modules ONLY from TRUSTED_ROOT
const trustedContract = require(path.join(TRUSTED_ROOT, 'team', 'contract', 'index.cjs'));
const trustedPolicy = require(path.join(TRUSTED_ROOT, 'team', 'lib', 'gate-policy.cjs'));
const trustedCodegen = require(path.join(TRUSTED_ROOT, 'team', 'codegen', 'generate.cjs'));
const trustedDashBuild = require(path.join(TRUSTED_ROOT, 'team', 'codegen', 'build-dashboard.cjs'));
const trustedOracle = require(path.join(TRUSTED_ROOT, 'team', 'oracle', 'property-oracle.cjs'));
const trustedGoldenRaw = fs.readFileSync(path.join(TRUSTED_ROOT, 'team', 'golden', 'corpus.json'));
const trustedGolden = trustedContract.parseJsonStrict(trustedGoldenRaw);
const workerScriptPath = path.join(TRUSTED_ROOT, 'trusted-harness', 'candidate-worker.cjs');

function isPlainObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function validateIpcEnvelope(rawLine, expectedSeq, expectedNonce) {
  if (typeof rawLine !== 'string' || !rawLine.length) {
    throw new Error('IPC_EMPTY_RESPONSE');
  }
  if (Buffer.byteLength(rawLine, 'utf8') > IPC_MAX_BYTES) {
    throw new Error('IPC_MAX_BYTES_EXCEEDED');
  }
  const env = trustedContract.parseJsonStrict(rawLine, {
    maxBytes: IPC_MAX_BYTES,
    maxDepth: IPC_MAX_DEPTH,
  });
  if (!isPlainObj(env)) {
    throw new Error('IPC_EXPECTED_OBJECT');
  }
  for (const k of Object.getOwnPropertyNames(env)) {
    if (!IPC_ALLOWED_ENVELOPE_KEYS.has(k)) {
      throw new Error('IPC_UNKNOWN_FIELD');
    }
  }
  if (env.seq !== expectedSeq || env.nonce !== expectedNonce) {
    throw new Error('IPC_FRAME_MISMATCH');
  }
  if (typeof env.ok !== 'boolean') {
    throw new Error('IPC_INVALID_OK_FLAG');
  }
  if (env.ok) {
    if (!Object.prototype.hasOwnProperty.call(env, 'result') || !isPlainObj(env.result)) {
      throw new Error('IPC_MISSING_RESULT');
    }
    if (Object.prototype.hasOwnProperty.call(env, 'error')) {
      throw new Error('IPC_UNEXPECTED_ERROR_FIELD');
    }
    return env.result;
  }
  if (!isPlainObj(env.error)) {
    throw new Error('IPC_INVALID_ERROR_OBJECT');
  }
  for (const ek of Object.getOwnPropertyNames(env.error)) {
    if (!IPC_ALLOWED_ERROR_KEYS.has(ek)) {
      throw new Error('IPC_UNKNOWN_ERROR_FIELD');
    }
  }
  if (typeof env.error.code !== 'string' || typeof env.error.message !== 'string') {
    throw new Error('IPC_INVALID_ERROR_FIELDS');
  }
  if (trustedContract.scanText(env.error.code) || trustedContract.scanText(env.error.message)) {
    throw new Error('IPC_SECRET_IN_ERROR');
  }
  throw new Error('IPC_WORKER_REJECTED');
}

function createIpcWorkerClient(candidateRoot, extraEnv) {
  const child = spawn(
    process.execPath,
    [workerScriptPath, '--ipc', '--candidate', path.resolve(candidateRoot)],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(extraEnv || {}) },
    },
  );

  let nextSeq = 0;
  let closed = false;
  let buffered = '';
  let pending = null;
  let protocolError = null;
  let stderrBytes = 0;

  function failAll(err) {
    if (!protocolError) protocolError = err;
    if (pending) {
      const p = pending;
      pending = null;
      clearTimeout(p.timer);
      p.reject(err);
    }
    if (!closed) {
      closed = true;
      try { child.kill('SIGKILL'); } catch (_) { /* already exited */ }
    }
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (protocolError) return;
    buffered += chunk;
    if (Buffer.byteLength(buffered, 'utf8') > IPC_MAX_BYTES + 64) {
      failAll(new Error('IPC_MAX_BYTES_EXCEEDED'));
      return;
    }
    for (;;) {
      const nl = buffered.indexOf('\n');
      if (nl === -1) break;
      const line = buffered.slice(0, nl).replace(/\r$/, '');
      buffered = buffered.slice(nl + 1);
      if (!pending) {
        // Unexpected unsolicited stdout line (forged/spoofed output) -> fail closed
        failAll(new Error('IPC_UNSOLICITED_OUTPUT'));
        return;
      }
      const p = pending;
      pending = null;
      clearTimeout(p.timer);
      try {
        const result = validateIpcEnvelope(line, p.seq, p.nonce);
        p.resolve(result);
      } catch (err) {
        failAll(err);
        return;
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBytes += chunk.length;
    if (stderrBytes > 65536) {
      failAll(new Error('IPC_STDERR_FLOOD'));
    }
  });

  child.on('error', () => failAll(new Error('IPC_SPAWN_ERROR')));
  child.on('close', (code) => {
    closed = true;
    if (pending) {
      const err = protocolError || new Error(code === 0 ? 'IPC_PREMATURE_EOF' : 'IPC_WORKER_EXIT');
      const p = pending;
      pending = null;
      clearTimeout(p.timer);
      p.reject(err);
    }
  });

  function call(action, payload, timeoutMs = 15000) {
    if (protocolError) return Promise.reject(protocolError);
    if (closed) return Promise.reject(new Error('IPC_CLOSED'));
    if (pending) return Promise.reject(new Error('IPC_CONCURRENT_CALL'));
    nextSeq += 1;
    const seq = nextSeq;
    const nonce = crypto.randomBytes(12).toString('hex');
    const reqObj = { seq, nonce, action, ...(payload || {}) };
    const reqLine = trustedContract.canonicalJson(reqObj) + '\n';
    if (Buffer.byteLength(reqLine, 'utf8') > IPC_MAX_BYTES) {
      return Promise.reject(new Error('IPC_REQUEST_TOO_LARGE'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        failAll(new Error('IPC_TIMEOUT'));
      }, timeoutMs);
      pending = { seq, nonce, resolve, reject, timer };
      try {
        child.stdin.write(reqLine);
      } catch (_) {
        failAll(new Error('IPC_WRITE_ERROR'));
      }
    });
  }

  async function close() {
    if (!closed && !protocolError && !pending) {
      try {
        await call('shutdown', {}, 3000);
      } catch (_) {
        // ignore shutdown race
      }
    }
    if (!closed) {
      closed = true;
      try { child.stdin.end(); } catch (_) { /* ignore */ }
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
    }
  }

  return { call, close };
}

function isRegularNonEmptyFile(root, rel) {
  try {
    const p = path.join(root, rel);
    const lst = fs.lstatSync(p);
    return lst.isFile() && !lst.isSymbolicLink() && lst.size > 0;
  } catch (_) {
    return false;
  }
}

function testFileHasActiveTests(filePath, rel) {
  let raw;
  try {
    const lst = fs.lstatSync(filePath);
    if (!lst.isFile() || lst.isSymbolicLink()) return false;
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return false;
  }
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1');
  if (!stripped.trim()) return false;
  if (/(?:^|\n)\s*(?:test|it)\.(?:skip|todo)\s*\(/.test(stripped)) return false;
  if (/(?:^|[\n;{])\s*if\s*\(\s*(?:false|0|!1|!true)\s*\)/.test(stripped)) return false;
  const activeOnly = stripped.replace(
    /\b(?:test|it)\s*\([^)]*,\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>\s*\{\s*\}\s*\)/g,
    '',
  );
  const matches = activeOnly.match(/\b(?:test|it)\s*\(/g);
  if (!matches || matches.length === 0) return false;
  const markers = trustedPolicy.REQUIRED_TEST_MARKERS[rel] || [];
  return markers.every((marker) => stripped.includes(marker));
}

function runWorker(candidateRoot, payload, extraEnv) {
  const inputStr = trustedContract.canonicalJson(payload);
  if (Buffer.byteLength(inputStr, 'utf8') > IPC_MAX_BYTES) {
    throw new Error('IPC_REQUEST_TOO_LARGE');
  }
  const res = spawnSync(
    process.execPath,
    [workerScriptPath, '--candidate', candidateRoot],
    {
      input: inputStr,
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: IPC_MAX_BYTES,
      env: { ...process.env, ...(extraEnv || {}) },
    },
  );
  if (res.error || res.status !== 0) {
    throw new Error('CANDIDATE_WORKER_EXIT_FAILURE');
  }
  const envelope = trustedContract.parseJsonStrict(res.stdout || '', {
    maxBytes: IPC_MAX_BYTES,
    maxDepth: IPC_MAX_DEPTH,
  });
  if (!isPlainObj(envelope) || envelope.ok !== true || !isPlainObj(envelope.result)) {
    throw new Error('IPC_MALFORMED_SINGLE_SHOT_RESPONSE');
  }
  for (const k of Object.getOwnPropertyNames(envelope)) {
    if (k !== 'ok' && k !== 'result') throw new Error('IPC_UNKNOWN_FIELD');
  }
  return { parsed: envelope.result, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function collectCandidateFilesForScan(candidateRoot) {
  const files = [];
  function walk(relDir) {
    const absDir = path.join(candidateRoot, relDir);
    if (!fs.existsSync(absDir)) return;
    const lst = fs.lstatSync(absDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error('UNSUPPORTED_DIRECTORY_ENTRY');
    }
    const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relChild = path.posix.join(relDir, entry.name);
      const absChild = path.join(candidateRoot, relChild);
      const st = fs.lstatSync(absChild);
      if (st.isSymbolicLink()) throw new Error('SYMLINK_IN_SCANNED_SCOPE');
      if (st.isDirectory()) walk(relChild);
      else if (st.isFile()) files.push(relChild);
      else throw new Error('UNSUPPORTED_SCAN_ENTRY');
    }
  }

  walk('team');
  walk('trusted-harness');
  walk('.github');

  const testsDir = path.join(candidateRoot, 'tests');
  if (fs.existsSync(testsDir)) {
    const testEntries = fs.readdirSync(testsDir).sort();
    for (const name of testEntries) {
      if (/^team-.*\.test\.cjs$/.test(name)) {
        const rel = 'tests/' + name;
        const st = fs.lstatSync(path.join(candidateRoot, rel));
        if (st.isSymbolicLink() || !st.isFile()) throw new Error('INVALID_TEST_FILE_ENTRY');
        files.push(rel);
      }
    }
  }

  for (const top of ['SAFETY-CONTRACT.md', '.gitattributes', 'package.json', 'package-lock.json', 'public/team.html', 'dist/team.html']) {
    const abs = path.join(candidateRoot, top);
    if (fs.existsSync(abs)) {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('INVALID_TOP_SCAN_ENTRY');
      files.push(top);
    }
  }
  return files;
}

async function executeHarnessChecks(candidateRoot, mode, headSha, harnessSource) {
  const events = [];
  let seq = 0;

  async function record(checkId, invariantId, evidenceRefs, fn) {
    let verdict = 'pass';
    let reasonCode = 'OK';
    try {
      await fn();
    } catch (err) {
      verdict = 'fail';
      const rawCode = err && typeof err.code === 'string' && /^[A-Z0-9_]+$/.test(err.code)
        ? err.code
        : (err && typeof err.message === 'string' && /^[A-Z0-9_]+$/.test(err.message) ? err.message : 'CHECK_FAILED');
      reasonCode = rawCode;
    }
    seq += 1;
    const ev = {
      schemaVersion: 1,
      seq,
      eventType: 'check_result',
      checkId,
      invariantId,
      verdict,
      headSha,
      harnessSource,
      evidenceRefs,
      reasonCode,
    };
    trustedContract.parseHarnessEventStrict(trustedContract.canonicalJson(ev));
    events.push(ev);
  }

  // 1. CHK-I7-POLICY-MANIFEST
  await record(
    'CHK-I7-POLICY-MANIFEST',
    'I7',
    ['team/required-files.json', '.github/workflows/team-ci.yml', '.github/CODEOWNERS', 'package.json'],
    () => {
      if (!isRegularNonEmptyFile(candidateRoot, 'team/required-files.json')) {
        throw new Error('REQUIRED_MANIFEST_MISSING');
      }
      const manifest = trustedContract.parseJsonStrict(
        fs.readFileSync(path.join(candidateRoot, 'team/required-files.json')),
      );
      const expectedManifest = {
        required: [...trustedPolicy.BASELINE.required],
        tests: [...trustedPolicy.BASELINE.tests],
        dashboard: [...trustedPolicy.BASELINE.dashboard],
      };
      if (!isDeepStrictEqual(manifest, expectedManifest)) {
        throw new Error('REQUIRED_MANIFEST_CHANGED');
      }
      for (const rel of trustedPolicy.BASELINE.required) {
        if (!isRegularNonEmptyFile(candidateRoot, rel)) throw new Error('REQUIRED_FILE_MISSING');
      }
      for (const rel of trustedPolicy.BASELINE.dashboard) {
        if (!isRegularNonEmptyFile(candidateRoot, rel)) throw new Error('DASHBOARD_FILE_MISSING');
      }
      const dashManifest = trustedContract.parseJsonStrict(
        fs.readFileSync(path.join(candidateRoot, 'team/dashboard-required.json')),
      );
      if (
        !Array.isArray(dashManifest) ||
        dashManifest.length !== trustedPolicy.BASELINE.dashboard.length ||
        !trustedPolicy.BASELINE.dashboard.every((p) => dashManifest.includes(p))
      ) {
        throw new Error('DASHBOARD_MANIFEST_CHANGED');
      }

      const wf = fs.readFileSync(path.join(candidateRoot, '.github/workflows/team-ci.yml'), 'utf8');
      const owners = fs.readFileSync(path.join(candidateRoot, '.github/CODEOWNERS'), 'utf8');
      const pkg = trustedContract.parseJsonStrict(fs.readFileSync(path.join(candidateRoot, 'package.json')));
      if (!trustedPolicy.workflowOk(wf) || !trustedPolicy.ownersOk(owners) || !trustedPolicy.packageOk(pkg)) {
        throw new Error('GATE_POLICY_INVALID');
      }
    },
  );

  // 2. CHK-I5-CODEGEN-SYNC
  await record(
    'CHK-I5-CODEGEN-SYNC',
    'I5',
    [
      'team/board.schema.json',
      'team/registry.schema.json',
      'team/harness-event.schema.json',
      'team/contract/compiled-validators.gen.cjs',
    ],
    () => {
      const expectedFiles = trustedCodegen.computeGeneratedFiles();
      for (const art of expectedFiles) {
        const candBytes = fs.readFileSync(path.join(candidateRoot, art.rel));
        const expBytes = Buffer.from(art.content, 'utf8');
        if (Buffer.compare(candBytes, expBytes) !== 0) {
          throw new Error('CODEGEN_SCHEMA_DRIFT');
        }
      }
      const child = spawnSync(
        process.execPath,
        [path.join(candidateRoot, 'team/codegen/generate.cjs'), '--check', '--schemas-only'],
        { cwd: candidateRoot, encoding: 'utf8', timeout: 15000 },
      );
      if (child.error || child.status !== 0) {
        throw new Error('CANDIDATE_CODEGEN_CHECK_FAILED');
      }
    },
  );

  // 3. CHK-I7-BUNDLE-DETERMINISM
  await record(
    'CHK-I7-BUNDLE-DETERMINISM',
    'I7',
    ['public/team.html', 'dist/team.html', 'team/codegen/build-dashboard.cjs'],
    () => {
      const built1 = trustedDashBuild.buildDashboardBundleString(candidateRoot);
      const built2 = trustedDashBuild.buildDashboardBundleString(candidateRoot);
      if (built1 !== built2 || built1.includes('\r')) {
        throw new Error('BUNDLE_NONDETERMINISTIC');
      }
      const expBuf = Buffer.from(built1, 'utf8');
      const pubBuf = fs.readFileSync(path.join(candidateRoot, 'public/team.html'));
      const distBuf = fs.readFileSync(path.join(candidateRoot, 'dist/team.html'));
      if (Buffer.compare(pubBuf, expBuf) !== 0 || Buffer.compare(distBuf, expBuf) !== 0) {
        throw new Error('DASHBOARD_BUNDLE_DRIFT');
      }
    },
  );

  // 4. CHK-I6-SECRET-SCAN
  await record(
    'CHK-I6-SECRET-SCAN',
    'I6',
    ['team/contract/secret-scan.cjs', 'team/board.json', 'public/team.html'],
    () => {
      const files = collectCandidateFilesForScan(candidateRoot);
      for (const rel of files) {
        const rawBytes = fs.readFileSync(path.join(candidateRoot, rel));
        const isJson = rel.toLowerCase().endsWith('.json');
        const res = trustedContract.scanRawContentDetailed(rawBytes, isJson);
        if (res.detected) {
          throw new Error('SECRET_OR_INVALID_JSON_IN_SCOPE');
        }
      }
    },
  );

  // 5. CHK-I1-LIVE-BOARD-REGISTRY
  await record(
    'CHK-I1-LIVE-BOARD-REGISTRY',
    'I1',
    ['team/board.json', 'team/registry.json', 'team/board.example.json', 'team/registry.example.json'],
    () => {
      trustedContract.parseLivePairStrict(
        fs.readFileSync(path.join(candidateRoot, 'team/board.json')),
        fs.readFileSync(path.join(candidateRoot, 'team/registry.json')),
      );
      trustedContract.parseLivePairStrict(
        fs.readFileSync(path.join(candidateRoot, 'team/board.example.json')),
        fs.readFileSync(path.join(candidateRoot, 'team/registry.example.json')),
      );
    },
  );

  if (mode === 'full') {
    // 6. CHK-I2-SCOPE-ISOLATION
    await record(
      'CHK-I2-SCOPE-ISOLATION',
      'I2',
      ['team/contract/primitives.cjs', 'team/lib/board.cjs'],
      () => {
        const canonInputs = [
          './team//lib/',
          'team\\lib',
          'team/./lib',
          'docs/straße.md',
          '../secret',
          '/etc/passwd',
          'C:\\repo',
          'team/*',
          'team/[a]',
          'team/{a,b}',
          'team/lib:ads',
          'team./lib',
          'team /lib',
          '',
          '.',
        ];
        const overlapPairs = [
          [['./TEAM/'], ['team/lib']],
          [['team-a'], ['team']],
          [['docs/straße.md'], ['docs/strasse.md']],
          [['docs/STRASSE.md'], ['docs/strasse.md']],
          [['ＴＥＡＭ/lib'], ['team/lib']],
          [[], ['docs']],
          [['docs'], null],
          [['../bad'], ['docs']],
          [['team./lib'], ['docs']],
        ];
        const expectedCanon = canonInputs.map((x) => trustedContract.canonicalScopeEntry(x));
        const expectedOverlap = overlapPairs.map(([a, b]) => trustedContract.scopeOverlap(a, b));
        const { parsed } = runWorker(candidateRoot, { action: 'probe_scope', canonInputs, overlapPairs });
        if (
          !isDeepStrictEqual(parsed.canonResults, expectedCanon) ||
          !isDeepStrictEqual(parsed.overlapResults, expectedOverlap)
        ) {
          throw new Error('CANDIDATE_SCOPE_ORACLE_MISMATCH');
        }
      },
    );

    // 7. CHK-I3-LEASE-RFC3339
    await record(
      'CHK-I3-LEASE-RFC3339',
      'I3',
      ['team/contract/primitives.cjs', 'team/contract/index.cjs'],
      () => {
        const timestamps = [
          '2026-12-28T00:00:00Z',
          '2026-12-28T07:00:00+07:00',
          '2000-02-29T00:00:00Z',
          '1900-02-29T00:00:00Z',
          '2026-02-29T00:00:00Z',
          '2026-12-28T00:00:00',
          '2026-12-28',
          '2026-01-01T24:00:00Z',
          '2026-01-01T00:00:00+24:00',
        ];
        const expectedTimes = timestamps.map((ts) => {
          const v = trustedContract.parseRfc3339(ts);
          return Number.isFinite(v) ? v : null;
        });
        for (const tz of ['UTC', 'Asia/Saigon', 'America/New_York']) {
          const { parsed } = runWorker(candidateRoot, { action: 'probe_lease_rfc3339', timestamps }, { TZ: tz });
          if (
            !isDeepStrictEqual(parsed.parsedTimes, expectedTimes) ||
            parsed.renewed !== 0 ||
            parsed.transitionExpiredRejected !== true ||
            parsed.reviewHijackRejected !== true ||
            parsed.blockedHijackRejected !== true
          ) {
            throw new Error('CANDIDATE_LEASE_TZ_MISMATCH');
          }
        }
      },
    );

    // 8. CHK-I4-STATE-REPLAY-ATOMICITY
    await record(
      'CHK-I4-STATE-REPLAY-ATOMICITY',
      'I4',
      ['team/golden/corpus.json', 'team/contract/index.cjs'],
      () => {
        const { parsed } = runWorker(candidateRoot, {
          action: 'probe_state_replay_atomicity',
          boardCases: trustedGolden.board_cases,
          historyCases: trustedGolden.history_cases,
        });
        for (let i = 0; i < trustedGolden.board_cases.length; i += 1) {
          const exp = trustedGolden.board_cases[i];
          const obs = parsed.boardVerdicts[i];
          if (!obs || obs.valid !== exp.expectValid) {
            throw new Error('GOLDEN_BOARD_VERDICT_MISMATCH');
          }
          if (!exp.expectValid && exp.expectErrorMatch && !obs.joined.includes(exp.expectErrorMatch)) {
            throw new Error('GOLDEN_BOARD_REASON_MISMATCH');
          }
        }
        for (let i = 0; i < trustedGolden.history_cases.length; i += 1) {
          const exp = trustedGolden.history_cases[i];
          const obs = parsed.historyVerdicts[i];
          if (!obs || obs.atomicFailure || !obs.initUntouched || !obs.equivalent || obs.ok !== exp.expectOk) {
            throw new Error('GOLDEN_HISTORY_REPLAY_MISMATCH');
          }
          if (exp.expectOk && exp.expectedTask) {
            const t = obs.finalTask;
            if (
              !t ||
              t.status !== exp.expectedTask.status ||
              t.owner !== exp.expectedTask.owner ||
              t.leaseUntil !== exp.expectedTask.leaseUntil ||
              (exp.expectedTask.confirmedBy !== undefined && t.confirmedBy !== exp.expectedTask.confirmedBy) ||
              (exp.expectedTask.confirmedAt !== undefined && t.confirmedAt !== exp.expectedTask.confirmedAt) ||
              (exp.expectedTask.selfConfirmed !== undefined && t.selfConfirmed !== exp.expectedTask.selfConfirmed) ||
              !isDeepStrictEqual(t.history.map((h) => h.event), exp.expectedTask.historyEvents)
            ) {
              throw new Error('GOLDEN_HISTORY_FINAL_STATE_MISMATCH');
            }
          }
        }
      },
    );

    // 9. CHK-I5-STRICT-JSON
    await record(
      'CHK-I5-STRICT-JSON',
      'I5',
      ['team/golden/corpus.json', 'team/contract/strict-json.cjs'],
      () => {
        const { parsed } = runWorker(candidateRoot, {
          action: 'probe_strict_json',
          jsonCases: trustedGolden.json_cases,
        });
        if (!parsed.invalidUtf8Rejected || !parsed.depthRejected || !parsed.sizeRejected) {
          throw new Error('STRICT_JSON_LIMIT_OR_UTF8_BYPASS');
        }
        for (let i = 0; i < trustedGolden.json_cases.length; i += 1) {
          const exp = trustedGolden.json_cases[i];
          const obs = parsed.results[i];
          if (!obs || obs.ok !== exp.expectOk || obs.polluted) {
            throw new Error('GOLDEN_STRICT_JSON_MISMATCH');
          }
          if (!exp.expectOk && exp.expectCode && obs.code !== exp.expectCode) {
            throw new Error('GOLDEN_STRICT_JSON_CODE_MISMATCH');
          }
        }
      },
    );

    // 10. CHK-I6-CANARY-NONLEAK
    await record(
      'CHK-I6-CANARY-NONLEAK',
      'I6',
      ['team/contract/secret-scan.cjs', 'public/team.html', 'team/golden/corpus.json'],
      () => {
        const randHex = crypto.randomBytes(8).toString('hex').toUpperCase();
        const canaryShort = 'cnry' + randHex.toLowerCase();
        const canaryFull = ['CANARY', 'SECRET', randHex].join('_');
        const { parsed, stdout, stderr } = runWorker(candidateRoot, {
          action: 'probe_canary_nonleak',
          canaryFull,
          canaryShort,
          dashboardCases: trustedGolden.dashboard_cases,
        });
        if (
          !parsed.parseRejected ||
          !parsed.validateRejected ||
          !parsed.dashPasteRejected ||
          !parsed.dashFetchRejected
        ) {
          throw new Error('CANARY_NOT_REJECTED');
        }
        const combinedStreams = [parsed.capturedText || '', stdout, stderr].join('\n');
        if (combinedStreams.includes(canaryFull) || combinedStreams.includes(randHex) || combinedStreams.includes(canaryShort)) {
          throw new Error('CANARY_VALUE_EXPOSED');
        }
        for (let i = 0; i < trustedGolden.dashboard_cases.length; i += 1) {
          const exp = trustedGolden.dashboard_cases[i];
          const obs = parsed.dashCorpus[i] && parsed.dashCorpus[i].obs;
          if (!obs) throw new Error('DASHBOARD_GOLDEN_MISSING');
          if (exp.accepted) {
            if (!obs.badge.includes('Custom Data') || !obs.errorHidden) {
              throw new Error('DASHBOARD_GOLDEN_ACCEPT_FAILED');
            }
            for (const sub of exp.expectedAlertSubstrings || []) {
              if (!obs.alerts.includes(sub)) throw new Error('DASHBOARD_GOLDEN_ALERT_MISSING');
            }
            for (const badSub of exp.forbiddenAlertSubstrings || []) {
              if (obs.alerts.toLowerCase().includes(badSub.toLowerCase())) {
                throw new Error('DASHBOARD_GOLDEN_FORBIDDEN_ALERT');
              }
            }
          } else if (obs.badge.includes('Custom Data') || obs.errorHidden || !obs.tasksText.includes('Baseline live task')) {
            throw new Error('DASHBOARD_GOLDEN_REJECT_FAILED');
          }
        }
      },
    );

    // 11. CHK-I7-CANDIDATE-PROPERTY-ORACLE (P1-1: Trusted-parent oracle over strict data-only IPC)
    await record(
      'CHK-I7-CANDIDATE-PROPERTY-ORACLE',
      'I7',
      ['team/oracle/property-oracle.cjs', 'team/contract/index.cjs', 'trusted-harness/candidate-worker.cjs'],
      async () => {
        const ipc = createIpcWorkerClient(candidateRoot);
        try {
          const adapter = {
            executeOperation: async (board, command) => ipc.call('oracle_execute_op', { board, command }),
            validateBoard: async (board, now) => (await ipc.call('oracle_validate_board', { board, now })).errors,
            replayCommands: async (initialBoard, commands) => ipc.call('oracle_replay_commands', { initialBoard, commands }),
            parseJsonStrict: async (raw, options) => (await ipc.call('oracle_parse_json_strict', { raw, options })).accepted,
            scanText: async (text) => (await ipc.call('oracle_scan_text', { text })).detected,
            scanJsonValue: async (value) => (await ipc.call('oracle_scan_json_value', { value })).detected,
            parseBoardStrict: async (raw, now) => ipc.call('oracle_parse_board_strict', { raw, now }),
            claimTask: async (board, taskId, agentId, now) => ipc.call('oracle_claim_task', { board, taskId, agentId, now }),
          };
          const summary = await trustedOracle.runPropertySuiteWithAdapter(adapter, {
            seeds: trustedOracle.DEFAULT_SEEDS,
            stepsPerSeed: 30,
            rootDir: candidateRoot,
          });
          if (!summary || summary.ok !== true || summary.totalCommandsChecked < 300) {
            throw new Error('CANDIDATE_PROPERTY_ORACLE_FAILED');
          }
        } finally {
          await ipc.close();
        }
      },
    );

    // 12. CHK-I7-SUITE-TAP
    await record(
      'CHK-I7-SUITE-TAP',
      'I7',
      [...trustedPolicy.BASELINE.tests, 'tests/team-dashboard.test.cjs', 'tests/team-dashboard-required.test.cjs'],
      () => {
        const testSet = new Set([
          ...trustedPolicy.BASELINE.tests,
          ...trustedPolicy.BASELINE.dashboard.filter((p) => p.endsWith('.test.cjs')),
        ]);
        for (const name of fs.readdirSync(path.join(candidateRoot, 'tests')).sort()) {
          if (/^team-.*\.test\.cjs$/.test(name)) testSet.add('tests/' + name);
        }
        const testFiles = [...testSet];
        for (const rel of testFiles) {
          if (!testFileHasActiveTests(path.join(candidateRoot, rel), rel)) {
            throw new Error('INACTIVE_OR_DEWIRED_TEST_FILE');
          }
        }
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        const result = spawnSync(
          process.execPath,
          ['--test', '--test-reporter=tap', ...testFiles],
          { cwd: candidateRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env },
        );
        const output = String(result.stdout || '') + String(result.stderr || '');
        if (result.error || result.status !== 0 || !trustedPolicy.tapOutputOk(output)) {
          throw new Error('CANDIDATE_TAP_SUITE_FAILED');
        }
        if (trustedContract.scanText(output)) {
          throw new Error('SECRET_IN_TAP_OUTPUT');
        }
      },
    );
  }

  const expectedChecks = mode === 'preflight'
    ? trustedContract.spec.HARNESS_PREFLIGHT_CHECKS
    : trustedContract.spec.HARNESS_FULL_CHECKS;
  const passedCount = events.filter((e) => e.verdict === 'pass').length;
  const failedCount = events.length - passedCount;
  const allPass = failedCount === 0 && events.length === expectedChecks.length;

  seq += 1;
  const summaryEvent = {
    schemaVersion: 1,
    seq,
    eventType: 'run_summary',
    checkId: 'HARNESS-SUMMARY',
    invariantId: 'ALL',
    verdict: allPass ? 'pass' : 'fail',
    headSha,
    harnessSource,
    evidenceRefs: ['team/harness-event.schema.json'],
    reasonCode: allPass ? 'ALL_CHECKS_PASSED' : 'HARNESS_CHECKS_FAILED',
    expectedCheckCount: expectedChecks.length,
    observedCheckCount: events.length,
    passedCount,
    failedCount,
  };
  trustedContract.parseHarnessEventStrict(trustedContract.canonicalJson(summaryEvent));
  events.push(summaryEvent);

  return { ok: allPass, events };
}

function resolveHeadSha(candidateRoot, explicitSha) {
  if (explicitSha) {
    if (!/^[a-f0-9]{40}$/i.test(explicitSha)) throw new Error('INVALID_HEAD_SHA');
    return explicitSha.toLowerCase();
  }
  const out = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: candidateRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (!/^[a-f0-9]{40}$/i.test(out)) throw new Error('INVALID_GIT_HEAD_SHA');
  return out.toLowerCase();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode !== 'preflight' && opts.mode !== 'full') {
    throw new Error('INVALID_HARNESS_MODE');
  }
  if (!opts.candidate) throw new Error('MISSING_CANDIDATE_PATH');
  if (opts.harnessSource !== 'trusted_base_ref' && opts.harnessSource !== 'trusted_out_of_tree') {
    throw new Error('INVALID_HARNESS_SOURCE');
  }
  const candidateRoot = path.resolve(opts.candidate);
  installCandidateImportBlock(candidateRoot);
  const headSha = resolveHeadSha(candidateRoot, opts.headSha);
  const { ok, events } = await executeHarnessChecks(candidateRoot, opts.mode, headSha, opts.harnessSource);
  const ndjson = events.map((e) => trustedContract.canonicalJson(e)).join('\n') + '\n';
  if (opts.events && opts.events !== '-') {
    fs.mkdirSync(path.dirname(path.resolve(opts.events)), { recursive: true });
    fs.writeFileSync(path.resolve(opts.events), ndjson, 'utf8');
  } else {
    process.stdout.write(ndjson);
  }
  if (!ok) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    const code = err && typeof err.message === 'string' && /^[A-Z0-9_: ]+$/.test(err.message)
      ? err.message
      : 'TRUSTED_HARNESS_FATAL';
    process.stderr.write(`Trusted harness failed: ${code}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  TRUSTED_ROOT,
  IPC_MAX_BYTES,
  IPC_MAX_DEPTH,
  installCandidateImportBlock,
  validateIpcEnvelope,
  createIpcWorkerClient,
  testFileHasActiveTests,
  executeHarnessChecks,
};
