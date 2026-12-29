'use strict';
/**
 * 40-Mutation Behavioral-Only Runner (P1-5) with Clean Apply/Revert & SHA-256 Proof.
 *
 * Strict classification:
 *  - `killed`:   Mutated files pass syntax check + module load check, test suite
 *                runs with a valid TAP plan (1..N, N > 0, no Bail out!), and at
 *                least one named behavioral test assertion fails.
 *  - `survived`: Mutated files pass syntax + load checks and all behavioral tests
 *                pass cleanly.
 *  - `invalid`:  Syntax error, JSON/HTML script parse error, module load failure
 *                (ReferenceError/TypeError/MODULE_NOT_FOUND), missing/corrupt TAP
 *                plan, harness crash, timeout, or spawn error. NEVER counted as killed.
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { MUTATIONS } = require('./definitions.cjs');
const { canonicalJson } = require('../contract/strict-json.cjs');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function checkFileSyntax(absPath, relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.cjs' || ext === '.js') {
    const res = spawnSync(process.execPath, ['--check', absPath], {
      encoding: 'utf8',
      timeout: 10000,
    });
    if (res.error || res.status !== 0) {
      return { ok: false, reason: 'SYNTAX_ERROR' };
    }
    return { ok: true, reason: null };
  }
  if (ext === '.json') {
    try {
      JSON.parse(fs.readFileSync(absPath, 'utf8'));
      return { ok: true, reason: null };
    } catch (_) {
      return { ok: false, reason: 'JSON_PARSE_ERROR' };
    }
  }
  if (ext === '.html') {
    try {
      const html = fs.readFileSync(absPath, 'utf8');
      const m = html.match(/<script>([\s\S]*)<\/script>/);
      if (!m) return { ok: false, reason: 'HTML_SCRIPT_MISSING' };
      new vm.Script(m[1]);
      return { ok: true, reason: null };
    } catch (_) {
      return { ok: false, reason: 'HTML_SCRIPT_SYNTAX_ERROR' };
    }
  }
  return { ok: true, reason: null };
}

function checkModuleLoad(rootDir, absPath, relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (ext !== '.cjs' && ext !== '.js') {
    return { ok: true, reason: null };
  }
  // Browser-only dashboard client references `document` at top level — checked via HTML script vm parse.
  if (relPath.replace(/\\/g, '/') === 'team/dashboard/client.cjs') {
    return { ok: true, reason: null };
  }
  const loaderScript = 'require(process.argv[1]);';
  const res = spawnSync(process.execPath, ['-e', loaderScript, absPath], {
    cwd: rootDir,
    encoding: 'utf8',
    timeout: 10000,
  });
  if (res.error || res.status !== 0) {
    return { ok: false, reason: 'MODULE_LOAD_ERROR' };
  }
  return { ok: true, reason: null };
}

function extractFailingTests(tapOutput, testFiles) {
  const names = [];
  for (const m of tapOutput.matchAll(/^not ok \d+ - (.+)$/gm)) {
    const label = m[1].trim();
    if (label && !names.includes(label)) names.push(label);
  }
  if (names.length === 0) {
    return [...testFiles];
  }
  return names.map((n) => `${testFiles[0]} :: ${n}`);
}

const LOAD_CRASH_PATTERNS = [
  /^#\s*SyntaxError:/m,
  /^#\s*Error:\s*Cannot find module\b/m,
  /code:\s*'MODULE_NOT_FOUND'/,
  /code:\s*'ERR_REQUIRE_ESM'/,
  /code:\s*'ERR_UNKNOWN_FILE_EXTENSION'/,
  /^Bail out!/m,
];

function classifyTapOutcome(testRes, testFiles) {
  if (testRes.error) {
    return { status: 'invalid', reason: 'RUNNER_SPAWN_OR_TIMEOUT_ERROR', killedBy: [] };
  }
  const tapOut = String(testRes.stdout || '') + String(testRes.stderr || '');
  const norm = tapOut.replace(/\r\n/g, '\n');

  if (LOAD_CRASH_PATTERNS.some((re) => re.test(norm))) {
    return { status: 'invalid', reason: 'LOAD_OR_SYNTAX_ERROR_IN_TAP', killedBy: [] };
  }

  const planMatch = /^1\.\.(\d+)$/m.exec(norm);
  if (!planMatch || Number(planMatch[1]) <= 0) {
    return { status: 'invalid', reason: 'MISSING_OR_EMPTY_TAP_PLAN', killedBy: [] };
  }
  const total = Number(planMatch[1]);
  const summary = {};
  for (const m of norm.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) {
    summary[m[1]] = Number(m[2]);
  }
  if (summary.tests !== total) {
    return { status: 'invalid', reason: 'TAP_COUNT_MISMATCH', killedBy: [] };
  }

  // Detect Node top-level test-file crash (e.g. `not ok 1 - path/to/file.test.cjs` with `error: 'test failed'`)
  const failedTestFileBlocks = [...norm.matchAll(/^not ok \d+ - (.+\.test\.cjs)\n\s*---([\s\S]*?)\.\.\./gm)];
  if (
    failedTestFileBlocks.length > 0 &&
    failedTestFileBlocks.every((b) => /error:\s*'test failed'/.test(b[2]) && /location:.*:1:1'/.test(b[2]))
  ) {
    return { status: 'invalid', reason: 'TEST_FILE_LOAD_CRASH', killedBy: [] };
  }

  if (summary.fail > 0 && /^not ok /m.test(norm)) {
    return {
      status: 'killed',
      reason: 'BEHAVIORAL_TEST_FAILURE',
      killedBy: extractFailingTests(norm, testFiles),
    };
  }

  if (testRes.status === 0 && summary.fail === 0 && summary.pass === total) {
    return { status: 'survived', reason: 'ALL_TESTS_PASSED', killedBy: [] };
  }

  return { status: 'invalid', reason: 'UNEXPECTED_RUNNER_EXIT', killedBy: [] };
}

function runAllMutations(rootDir, options) {
  const opts = options || {};
  const list = opts.mutations || MUTATIONS;
  if (!opts.allowCustomCount && list.length !== 40) {
    throw new Error(`Expected exactly 40 critical mutations, found ${list.length}`);
  }

  const trackedSet = new Set(['public/team.html', 'dist/team.html']);
  for (const mut of list) {
    for (const edit of mut.edits) trackedSet.add(edit.file);
  }

  const baselineSnapshots = new Map();
  for (const rel of trackedSet) {
    const abs = path.join(rootDir, rel);
    const buf = fs.readFileSync(abs);
    baselineSnapshots.set(rel, { buf, hash: sha256(buf) });
  }

  const results = [];
  let killedCount = 0;
  const survivors = [];
  const invalidIds = [];

  for (const mut of list) {
    const touchedInThisMut = new Set(mut.edits.map((e) => e.file));
    if (mut.rebuildDashboard) {
      touchedInThisMut.add('public/team.html');
      touchedInThisMut.add('dist/team.html');
    }

    try {
      const workingText = new Map();
      for (const edit of mut.edits) {
        const current = workingText.has(edit.file)
          ? workingText.get(edit.file)
          : baselineSnapshots.get(edit.file).buf.toString('utf8');
        const occurrences = current.split(edit.target).length - 1;
        if (occurrences !== 1) {
          invalidIds.push(mut.id);
          results.push({
            id: mut.id,
            category: mut.category,
            invariantId: mut.invariantId,
            description: mut.description,
            files: [...new Set(mut.edits.map((e) => e.file))],
            status: 'invalid',
            reason: `TARGET_MATCH_COUNT_${occurrences}`,
            killedBy: [],
          });
          workingText.clear();
          break;
        }
        workingText.set(edit.file, current.replace(edit.target, () => edit.replacement));
      }
      if (workingText.size === 0) continue;

      for (const [rel, content] of workingText.entries()) {
        fs.writeFileSync(path.join(rootDir, rel), Buffer.from(content, 'utf8'));
      }

      // 1. Syntax check every mutated source file BEFORE running tests
      let invalidReason = null;
      for (const rel of workingText.keys()) {
        const syn = checkFileSyntax(path.join(rootDir, rel), rel);
        if (!syn.ok) {
          invalidReason = syn.reason;
          break;
        }
      }
      if (invalidReason) {
        invalidIds.push(mut.id);
        results.push({
          id: mut.id,
          category: mut.category,
          invariantId: mut.invariantId,
          description: mut.description,
          files: [...new Set(mut.edits.map((e) => e.file))],
          status: 'invalid',
          reason: invalidReason,
          killedBy: [],
        });
        continue;
      }

      // 2. Module load check every mutated JS/CJS file BEFORE running tests
      for (const rel of workingText.keys()) {
        const ld = checkModuleLoad(rootDir, path.join(rootDir, rel), rel);
        if (!ld.ok) {
          invalidReason = ld.reason;
          break;
        }
      }
      if (invalidReason) {
        invalidIds.push(mut.id);
        results.push({
          id: mut.id,
          category: mut.category,
          invariantId: mut.invariantId,
          description: mut.description,
          files: [...new Set(mut.edits.map((e) => e.file))],
          status: 'invalid',
          reason: invalidReason,
          killedBy: [],
        });
        continue;
      }

      if (mut.rebuildDashboard) {
        const buildRes = spawnSync(
          process.execPath,
          [path.join(rootDir, 'team/codegen/build-dashboard.cjs')],
          { cwd: rootDir, encoding: 'utf8', timeout: 15000 },
        );
        if (buildRes.error || buildRes.status !== 0) {
          invalidIds.push(mut.id);
          results.push({
            id: mut.id,
            category: mut.category,
            invariantId: mut.invariantId,
            description: mut.description,
            files: [...new Set(mut.edits.map((e) => e.file))],
            status: 'invalid',
            reason: 'DASHBOARD_BUILD_FAILED',
            killedBy: [],
          });
          continue;
        }
        const htmlSyn = checkFileSyntax(path.join(rootDir, 'public/team.html'), 'public/team.html');
        if (!htmlSyn.ok) {
          invalidIds.push(mut.id);
          results.push({
            id: mut.id,
            category: mut.category,
            invariantId: mut.invariantId,
            description: mut.description,
            files: [...new Set(mut.edits.map((e) => e.file))],
            status: 'invalid',
            reason: htmlSyn.reason,
            killedBy: [],
          });
          continue;
        }
      }

      // 3. Execute behavioral tests and classify strictly via TAP outcome
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const testRes = spawnSync(
        process.execPath,
        ['--test', '--test-reporter=tap', ...mut.testFiles],
        { cwd: rootDir, encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024, env },
      );
      let outcome = classifyTapOutcome(testRes, mut.testFiles);

      // If a mutant declares expectedErrorCode, require its test files to explicitly assert err.code
      if (mut.expectedErrorCode && outcome.status === 'killed') {
        const escaped = mut.expectedErrorCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const codeAssertRe = new RegExp(`err\\.code\\s*===\\s*['"]${escaped}['"]`);
        const hasErrCodeAssert = mut.testFiles.some((tf) => {
          try {
            return codeAssertRe.test(fs.readFileSync(path.join(rootDir, tf), 'utf8'));
          } catch (_) {
            return false;
          }
        });
        if (!hasErrCodeAssert) {
          outcome = { status: 'invalid', reason: 'MISSING_ERR_CODE_ASSERTION', killedBy: [] };
        }
      }

      if (outcome.status === 'killed') {
        killedCount += 1;
      } else if (outcome.status === 'survived') {
        survivors.push(mut.id);
      } else {
        invalidIds.push(mut.id);
      }
      results.push({
        id: mut.id,
        category: mut.category,
        invariantId: mut.invariantId,
        description: mut.description,
        ...(mut.expectedErrorCode ? { expectedErrorCode: mut.expectedErrorCode } : {}),
        files: [...new Set(mut.edits.map((e) => e.file))],
        status: outcome.status,
        reason: outcome.reason,
        killedBy: outcome.killedBy,
      });
    } finally {
      for (const rel of touchedInThisMut) {
        const snap = baselineSnapshots.get(rel);
        const abs = path.join(rootDir, rel);
        fs.writeFileSync(abs, snap.buf);
        const postHash = sha256(fs.readFileSync(abs));
        if (postHash !== snap.hash) {
          throw new Error(`CRITICAL: Failed to restore exact original bytes for ${rel} after ${mut.id}`);
        }
      }
    }
  }

  for (const [rel, snap] of baselineSnapshots.entries()) {
    const curHash = sha256(fs.readFileSync(path.join(rootDir, rel)));
    if (curHash !== snap.hash) {
      throw new Error(`CRITICAL: Post-run SHA-256 mismatch on ${rel}`);
    }
  }

  const summary = {
    contract: 'ROUND10-SAFETY-CONTRACT',
    behavioralOnly: true,
    total: list.length,
    killed: killedCount,
    survived: survivors.length,
    invalid: invalidIds.length,
    equivalent: 0,
    survivors,
    invalidIds,
    treeCleanRestored: true,
    mutations: results,
  };

  if (opts.writeResults) {
    const outPath = path.join(rootDir, 'team', 'mutations', 'results.json');
    fs.writeFileSync(outPath, canonicalJson(summary, 2) + '\n', 'utf8');
  }

  return summary;
}

if (require.main === module) {
  const rootDir = path.resolve(__dirname, '..', '..');
  const writeResults = process.argv.slice(2).includes('--write-results');
  const summary = runAllMutations(rootDir, { writeResults });
  process.stdout.write(
    `Mutation testing complete: killed/total = ${summary.killed}/${summary.total}, survivors = ${summary.survived}, invalid = ${summary.invalid}\n`,
  );
  if (summary.survived > 0 || summary.invalid > 0) {
    if (summary.survived > 0) console.error('Surviving mutations: ' + summary.survivors.join(', '));
    if (summary.invalid > 0) console.error('Invalid/error mutations: ' + summary.invalidIds.join(', '));
    process.exitCode = 1;
  }
}

module.exports = {
  checkFileSyntax,
  checkModuleLoad,
  classifyTapOutcome,
  runAllMutations,
};
