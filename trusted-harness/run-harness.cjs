'use strict';
/**
 * Independent Authoritative Out-of-Tree Trusted Harness (Requirement 7 / I1–I7).
 *
 * Security invariants enforced by this runner:
 *  1. Must run from a TRUSTED_ROOT directory outside `candidateDir`.
 *  2. Hard-blocks Node's `Module._load` from ever importing any module inside
 *     `candidateDir` into this verdict process (zero candidate influence).
 *  3. Reads candidate artifacts as untrusted bytes (`fs.readFileSync`) or spawns
 *     isolated child processes (`candidate-worker.cjs`, `node --test`) and
 *     validates all outputs against TRUSTED_ROOT's contract, golden corpus,
 *     and property oracle.
 *  4. Emits strict-JSON, schema-validated NDJSON events (`check_result` +
 *     `run_summary`) verified independently by `verify-events.cjs`.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { spawnSync, execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

const TRUSTED_ROOT = path.resolve(__dirname, '..');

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

function installCandidateImportBlock(candidateRoot) {
  const normCand = path.resolve(candidateRoot);
  if (TRUSTED_ROOT === normCand || TRUSTED_ROOT.startsWith(normCand + path.sep)) {
    throw new Error('Trusted harness must run from an isolated directory outside candidateRoot');
  }
  const origLoad = Module._load;
  Module._load = function guardedLoad(request, parent, isMain) {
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
    return origLoad.apply(this, arguments);
  };
}

// Load trusted modules ONLY from TRUSTED_ROOT
const trustedContract = require(path.join(TRUSTED_ROOT, 'team', 'contract', 'index.cjs'));
const trustedPolicy = require(path.join(TRUSTED_ROOT, 'team', 'lib', 'gate-policy.cjs'));
const trustedCodegen = require(path.join(TRUSTED_ROOT, 'team', 'codegen', 'generate.cjs'));
const trustedDashBuild = require(path.join(TRUSTED_ROOT, 'team', 'codegen', 'build-dashboard.cjs'));
const trustedGoldenRaw = fs.readFileSync(path.join(TRUSTED_ROOT, 'team', 'golden', 'corpus.json'));
const trustedGolden = trustedContract.parseJsonStrict(trustedGoldenRaw);
const trustedOraclePath = path.join(TRUSTED_ROOT, 'team', 'oracle', 'property-oracle.cjs');
const workerScriptPath = path.join(TRUSTED_ROOT, 'trusted-harness', 'candidate-worker.cjs');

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
  const res = spawnSync(
    process.execPath,
    [workerScriptPath, '--candidate', candidateRoot],
    {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...(extraEnv || {}) },
    },
  );
  if (res.error || res.status !== 0) {
    throw new Error('CANDIDATE_WORKER_EXIT_FAILURE');
  }
  const parsed = trustedContract.parseJsonStrict(res.stdout || '');
  return { parsed, stdout: res.stdout || '', stderr: res.stderr || '' };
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

function executeHarnessChecks(candidateRoot, mode, headSha, harnessSource) {
  const events = [];
  let seq = 0;

  function record(checkId, invariantId, evidenceRefs, fn) {
    let verdict = 'pass';
    let reasonCode = 'OK';
    try {
      fn();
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
    // Self-validate every emitted event against strict JSON + compiled schema
    trustedContract.parseHarnessEventStrict(trustedContract.canonicalJson(ev));
    events.push(ev);
  }

  // 1. CHK-I7-POLICY-MANIFEST
  record(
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
  record(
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
      // Also run candidate's own codegen --check in an isolated child process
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
  record(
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
  record(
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
  record(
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
    record(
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
    record(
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
    record(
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
    record(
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
    record(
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
        // Verify dashboard golden cases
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

    // 11. CHK-I7-CANDIDATE-PROPERTY-ORACLE
    record(
      'CHK-I7-CANDIDATE-PROPERTY-ORACLE',
      'I7',
      ['team/oracle/property-oracle.cjs', 'team/contract/index.cjs'],
      () => {
        const { parsed } = runWorker(candidateRoot, {
          action: 'probe_property_suite',
          trustedOraclePath,
          seeds: [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010, 1011, 1012],
          stepsPerSeed: 30,
        });
        if (!parsed.summary || parsed.summary.ok !== true || parsed.summary.totalCommandsChecked < 300) {
          throw new Error('CANDIDATE_PROPERTY_ORACLE_FAILED');
        }
      },
    );

    // 12. CHK-I7-SUITE-TAP
    record(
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

if (require.main === module) {
  try {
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
    const { ok, events } = executeHarnessChecks(candidateRoot, opts.mode, headSha, opts.harnessSource);
    const ndjson = events.map((e) => trustedContract.canonicalJson(e)).join('\n') + '\n';
    if (opts.events && opts.events !== '-') {
      fs.mkdirSync(path.dirname(path.resolve(opts.events)), { recursive: true });
      fs.writeFileSync(path.resolve(opts.events), ndjson, 'utf8');
    } else {
      process.stdout.write(ndjson);
    }
    if (!ok) process.exitCode = 1;
  } catch (err) {
    const code = err && typeof err.message === 'string' && /^[A-Z0-9_: ]+$/.test(err.message)
      ? err.message
      : 'TRUSTED_HARNESS_FATAL';
    process.stderr.write(`Trusted harness failed: ${code}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  TRUSTED_ROOT,
  installCandidateImportBlock,
  testFileHasActiveTests,
  executeHarnessChecks,
};
