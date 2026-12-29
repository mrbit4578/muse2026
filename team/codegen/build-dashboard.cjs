'use strict';
/**
 * Deterministic Dashboard Bundle Builder (Requirement 5 / I7).
 * Assembles public/team.html and dist/team.html directly from:
 *  - team/dashboard/template.html
 *  - team/contract/{spec,strict-json,primitives,secret-scan,compiled-validators.gen,index}.cjs
 *  - team/board.example.json
 *  - team/dashboard/client.cjs
 *
 * Guarantees:
 *  - Same inputs -> byte-identical LF output (no timestamps, randomness,
 *    absolute paths, or unordered directory scans).
 *  - Fails closed if output contains external script tags, unsafe DOM HTML sinks,
 *    or any secret-like pattern.
 */

const fs = require('node:fs');
const path = require('node:path');
const contract = require('../contract/index.cjs');

const BUNDLE_PLACEHOLDER = '/*__TEAM_DASHBOARD_BUNDLE__*/';

// Fixed topological order of shared contract + client modules (no fs.readdir).
const MODULE_ENTRIES = Object.freeze([
  Object.freeze({ id: 'contract/spec.cjs', relPath: 'team/contract/spec.cjs', rewriteMap: Object.freeze({}) }),
  Object.freeze({
    id: 'contract/strict-json.cjs',
    relPath: 'team/contract/strict-json.cjs',
    rewriteMap: Object.freeze({ './spec.cjs': 'contract/spec.cjs' }),
  }),
  Object.freeze({
    id: 'contract/primitives.cjs',
    relPath: 'team/contract/primitives.cjs',
    rewriteMap: Object.freeze({}),
  }),
  Object.freeze({
    id: 'contract/secret-scan.cjs',
    relPath: 'team/contract/secret-scan.cjs',
    rewriteMap: Object.freeze({
      './spec.cjs': 'contract/spec.cjs',
      './strict-json.cjs': 'contract/strict-json.cjs',
    }),
  }),
  Object.freeze({
    id: 'contract/compiled-validators.gen.cjs',
    relPath: 'team/contract/compiled-validators.gen.cjs',
    rewriteMap: Object.freeze({
      './strict-json.cjs': 'contract/strict-json.cjs',
      './primitives.cjs': 'contract/primitives.cjs',
    }),
  }),
  Object.freeze({
    id: 'contract/index.cjs',
    relPath: 'team/contract/index.cjs',
    rewriteMap: Object.freeze({
      './spec.cjs': 'contract/spec.cjs',
      './strict-json.cjs': 'contract/strict-json.cjs',
      './primitives.cjs': 'contract/primitives.cjs',
      './secret-scan.cjs': 'contract/secret-scan.cjs',
      './compiled-validators.gen.cjs': 'contract/compiled-validators.gen.cjs',
    }),
  }),
  Object.freeze({
    id: 'dashboard/client.cjs',
    relPath: 'team/dashboard/client.cjs',
    rewriteMap: Object.freeze({
      '../contract/index.cjs': 'contract/index.cjs',
      '__example_board__': '__example_board__',
    }),
  }),
]);

function normalizeLf(str) {
  return str.replace(/\r\n|\r/g, '\n');
}

function rewriteRequires(source, rewriteMap, moduleId) {
  return source.replace(/\brequire\(\s*(['"])([^'"]+)\1\s*\)/g, (_full, _q, specName) => {
    if (!Object.prototype.hasOwnProperty.call(rewriteMap, specName)) {
      throw new Error(`Unmapped require('${specName}') in bundled module ${moduleId}`);
    }
    return `__require(${JSON.stringify(rewriteMap[specName])})`;
  });
}

function buildDashboardBundleString(rootDir) {
  const templateRaw = normalizeLf(
    fs.readFileSync(path.join(rootDir, 'team', 'dashboard', 'template.html'), 'utf8'),
  );
  if (!templateRaw.includes(BUNDLE_PLACEHOLDER)) {
    throw new Error('Dashboard template missing bundle placeholder');
  }

  const exampleRaw = fs.readFileSync(path.join(rootDir, 'team', 'board.example.json'));
  const exampleBoard = contract.parseBoardStrict(exampleRaw);
  const canonicalExampleJson = contract.canonicalJson(exampleBoard);

  const chunks = [];
  chunks.push('(function () {');
  chunks.push("  'use strict';");
  chunks.push('  const __modules = Object.create(null);');
  chunks.push('  const __cache = Object.create(null);');
  chunks.push('  function __define(id, factory) { __modules[id] = factory; }');
  chunks.push('  function __require(id) {');
  chunks.push('    if (Object.prototype.hasOwnProperty.call(__cache, id)) return __cache[id].exports;');
  chunks.push('    if (!Object.prototype.hasOwnProperty.call(__modules, id)) throw new Error("Unknown bundled module: " + id);');
  chunks.push('    const mod = { exports: {} };');
  chunks.push('    __cache[id] = mod;');
  chunks.push('    __modules[id](mod, mod.exports, __require);');
  chunks.push('    return mod.exports;');
  chunks.push('  }');
  chunks.push('');
  chunks.push(`  __define("__example_board__", function (module) { module.exports = ${canonicalExampleJson}; });`);
  chunks.push('');

  for (const entry of MODULE_ENTRIES) {
    const fileContent = normalizeLf(fs.readFileSync(path.join(rootDir, entry.relPath), 'utf8'));
    const body = rewriteRequires(fileContent, entry.rewriteMap, entry.id)
      .replace(/^'use strict';\n?/, '');
    chunks.push(`  __define(${JSON.stringify(entry.id)}, function (module, exports, __require) {`);
    for (const line of body.split('\n')) {
      chunks.push(line.length > 0 ? '    ' + line : '');
    }
    chunks.push('  });');
    chunks.push('');
  }

  chunks.push('  __require("dashboard/client.cjs");');
  chunks.push('}());');

  const scriptBundle = chunks.join('\n');
  if (scriptBundle.includes('</script')) {
    throw new Error('Bundled script contains unexpected closing script sequence');
  }

  const parts = templateRaw.split(BUNDLE_PLACEHOLDER);
  if (parts.length !== 2) {
    throw new Error('Dashboard template must contain exactly one bundle placeholder');
  }
  const html = parts[0] + scriptBundle + parts[1];

  // Fail-closed static safety assertions on generated HTML
  if (/<script[^>]+src\s*=/i.test(html)) {
    throw new Error('Generated dashboard bundle contains forbidden external script src');
  }
  const forbiddenSink = new RegExp('inner' + 'HTML', 'i');
  if (forbiddenSink.test(html)) {
    throw new Error('Generated dashboard bundle contains forbidden HTML sink');
  }
  const secretHit = contract.scanRawContentDetailed(html, false);
  if (secretHit.detected) {
    throw new Error('Generated dashboard bundle failed secret scan: ' + secretHit.reasonCode);
  }

  return html;
}

function buildOrCheckDashboard(rootDir, options) {
  const opts = options || {};
  const checkOnly = Boolean(opts.check);
  const html = buildDashboardBundleString(rootDir);
  const expectedBuf = Buffer.from(html, 'utf8');
  const targets = ['public/team.html', 'dist/team.html'];
  const drifted = [];

  for (const rel of targets) {
    const abs = path.join(rootDir, rel);
    const cur = fs.existsSync(abs) ? fs.readFileSync(abs) : null;
    if (cur === null || Buffer.compare(cur, expectedBuf) !== 0) {
      drifted.push(rel);
      if (!checkOnly) {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, expectedBuf);
      }
    }
  }

  return { ok: !checkOnly || drifted.length === 0, drifted, byteLength: expectedBuf.length };
}

if (require.main === module) {
  const rootDir = path.resolve(__dirname, '..', '..');
  const check = process.argv.slice(2).includes('--check');
  const res = buildOrCheckDashboard(rootDir, { check });
  if (!res.ok) {
    console.error('Dashboard bundle drift detected in: ' + res.drifted.join(', '));
    process.exitCode = 1;
  }
}

module.exports = {
  MODULE_ENTRIES,
  buildDashboardBundleString,
  buildOrCheckDashboard,
};
