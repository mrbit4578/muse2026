'use strict';
/**
 * 40-Mutation Runner with Clean Apply/Revert & SHA-256 Tree Integrity Check.
 * Applies each critical mutation M01..M40 one at a time, executes its named
 * test suite(s) via TAP to capture the exact test(s) that kill the mutant,
 * unconditionally restores the exact original file bytes in `finally`, and
 * verifies pre/post SHA-256 identity on every touched file.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { MUTATIONS } = require('./definitions.cjs');
const { canonicalJson } = require('../contract/strict-json.cjs');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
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

function runAllMutations(rootDir, options) {
  const opts = options || {};
  if (MUTATIONS.length !== 40) {
    throw new Error(`Expected exactly 40 critical mutations, found ${MUTATIONS.length}`);
  }

  // Snapshot original bytes & SHA-256 for every file touched by any mutation
  // (plus public/team.html and dist/team.html for rebuildDashboard mutations).
  const trackedSet = new Set(['public/team.html', 'dist/team.html']);
  for (const mut of MUTATIONS) {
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

  for (const mut of MUTATIONS) {
    const touchedInThisMut = new Set(mut.edits.map((e) => e.file));
    if (mut.rebuildDashboard) {
      touchedInThisMut.add('public/team.html');
      touchedInThisMut.add('dist/team.html');
    }

    try {
      // Apply all edits for this mutation, asserting unique target occurrence
      const workingText = new Map();
      for (const edit of mut.edits) {
        const current = workingText.has(edit.file)
          ? workingText.get(edit.file)
          : baselineSnapshots.get(edit.file).buf.toString('utf8');
        const occurrences = current.split(edit.target).length - 1;
        if (occurrences !== 1) {
          throw new Error(
            `Mutation ${mut.id} target in ${edit.file} matched ${occurrences} times (must match exactly 1)`,
          );
        }
        const updated = current.replace(edit.target, edit.replacement);
        workingText.set(edit.file, updated);
      }

      for (const [rel, content] of workingText.entries()) {
        fs.writeFileSync(path.join(rootDir, rel), Buffer.from(content, 'utf8'));
      }

      if (mut.rebuildDashboard) {
        const buildRes = spawnSync(
          process.execPath,
          [path.join(rootDir, 'team/codegen/build-dashboard.cjs')],
          { cwd: rootDir, encoding: 'utf8', timeout: 15000 },
        );
        if (buildRes.error || buildRes.status !== 0) {
          // Killed at bundle build boundary itself
          killedCount += 1;
          results.push({
            id: mut.id,
            category: mut.category,
            invariantId: mut.invariantId,
            description: mut.description,
            files: [...mut.edits.map((e) => e.file)],
            status: 'killed',
            killedBy: ['team/codegen/build-dashboard.cjs :: build-time contract assertion'],
          });
          continue;
        }
      }

      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const testRes = spawnSync(
        process.execPath,
        ['--test', '--test-reporter=tap', ...mut.testFiles],
        { cwd: rootDir, encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024, env },
      );
      const tapOut = String(testRes.stdout || '') + String(testRes.stderr || '');
      const killed = Boolean(testRes.error || testRes.status !== 0 || /^not ok /m.test(tapOut));

      if (killed) {
        killedCount += 1;
        results.push({
          id: mut.id,
          category: mut.category,
          invariantId: mut.invariantId,
          description: mut.description,
          files: [...new Set(mut.edits.map((e) => e.file))],
          status: 'killed',
          killedBy: extractFailingTests(tapOut, mut.testFiles),
        });
      } else {
        survivors.push(mut.id);
        results.push({
          id: mut.id,
          category: mut.category,
          invariantId: mut.invariantId,
          description: mut.description,
          files: [...new Set(mut.edits.map((e) => e.file))],
          status: 'survived',
          killedBy: [],
        });
      }
    } finally {
      // Unconditionally restore exact original byte Buffers and verify SHA-256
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

  // Final full baseline SHA-256 verification across all tracked files
  for (const [rel, snap] of baselineSnapshots.entries()) {
    const curHash = sha256(fs.readFileSync(path.join(rootDir, rel)));
    if (curHash !== snap.hash) {
      throw new Error(`CRITICAL: Post-run SHA-256 mismatch on ${rel}`);
    }
  }

  const summary = {
    contract: 'ROUND10-SAFETY-CONTRACT',
    total: MUTATIONS.length,
    killed: killedCount,
    survived: survivors.length,
    equivalent: 0,
    survivors,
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
    `Mutation testing complete: killed/total = ${summary.killed}/${summary.total}, survivors = ${summary.survived}\n`,
  );
  if (summary.survived > 0) {
    console.error('Surviving mutations: ' + summary.survivors.join(', '));
    process.exitCode = 1;
  }
}

module.exports = { runAllMutations };
