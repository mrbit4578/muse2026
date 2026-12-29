'use strict';
/**
 * Pinned CI & Repository Governance Policy (I7).
 * Exact structural allowlists for .github/workflows/team-ci.yml,
 * .github/CODEOWNERS, package.json scripts, required file manifest,
 * and TAP test runner output.
 */

const EXPECTED_WORKFLOW = [
  'name: team-ci',
  '',
  'on:',
  '  pull_request:',
  '  push:',
  '    branches: [main]',
  '',
  'permissions:',
  '  contents: read',
  '',
  'concurrency:',
  '  group: ${{ github.workflow }}-${{ github.ref }}',
  '  cancel-in-progress: true',
  '',
  'jobs:',
  '  policy:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: actions/checkout@v4',
  '        with:',
  '          fetch-depth: 0',
  '      - uses: actions/setup-node@v4',
  '        with:',
  '          node-version: 22',
  '      - name: Stage out-of-tree trusted harness',
  '        run: |',
  '          set -euo pipefail',
  '          TRUSTED_DIR="${RUNNER_TEMP}/muse-trusted-policy"',
  '          chmod -R u+w "$TRUSTED_DIR" 2>/dev/null || true',
  '          rm -rf "$TRUSTED_DIR" && mkdir -p "$TRUSTED_DIR"',
  '          BASE_SHA="${{ github.event_name == \'pull_request\' && github.event.pull_request.base.sha || github.event.before }}"',
  '          if [[ "$BASE_SHA" =~ ^[0-9a-fA-F]{40}$ ]] && [[ "$BASE_SHA" != "0000000000000000000000000000000000000000" ]] && git cat-file -e "${BASE_SHA}:trusted-harness/run-harness.cjs" 2>/dev/null; then',
  '            git archive "$BASE_SHA" trusted-harness team/contract team/codegen team/dashboard team/golden team/oracle team/lib/gate-policy.cjs team/required-files.json team/dashboard-required.json | tar -x -C "$TRUSTED_DIR"',
  '            echo "HARNESS_SOURCE=trusted_base_ref" >> "$GITHUB_ENV"',
  '          else',
  '            if [[ "$BASE_SHA" =~ ^[0-9a-fA-F]{40}$ ]] && [[ "$BASE_SHA" != "0000000000000000000000000000000000000000" ]]; then',
  '              if git log -1 --format=%H "$BASE_SHA" -- trusted-harness/run-harness.cjs | grep -q .; then',
  '                echo "Trusted harness existed in base history but is missing at base tip" >&2',
  '                exit 1',
  '              fi',
  '            fi',
  '            tar -cf - trusted-harness team/contract team/codegen team/dashboard team/golden team/oracle team/lib/gate-policy.cjs team/required-files.json team/dashboard-required.json | tar -x -C "$TRUSTED_DIR"',
  '            echo "HARNESS_SOURCE=trusted_out_of_tree" >> "$GITHUB_ENV"',
  '          fi',
  '          chmod -R a-w "$TRUSTED_DIR"',
  '          echo "TRUSTED_DIR=$TRUSTED_DIR" >> "$GITHUB_ENV"',
  '      - name: Run out-of-tree preflight checks',
  '        run: |',
  '          HEAD_SHA="$(git rev-parse HEAD)"',
  '          node "${TRUSTED_DIR}/trusted-harness/run-harness.cjs" \\',
  '            --mode preflight \\',
  '            --candidate "$GITHUB_WORKSPACE" \\',
  '            --head-sha "$HEAD_SHA" \\',
  '            --harness-source "$HARNESS_SOURCE" \\',
  '            --events "${RUNNER_TEMP}/policy-events.ndjson"',
  '      - name: Verify preflight structured events',
  '        run: |',
  '          HEAD_SHA="$(git rev-parse HEAD)"',
  '          node "${TRUSTED_DIR}/trusted-harness/verify-events.cjs" \\',
  '            --mode preflight \\',
  '            --events "${RUNNER_TEMP}/policy-events.ndjson" \\',
  '            --expected-head-sha "$HEAD_SHA"',
  '  test:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: actions/checkout@v4',
  '        with:',
  '          fetch-depth: 0',
  '      - uses: actions/setup-node@v4',
  '        with:',
  '          node-version: 22',
  '      - name: Stage out-of-tree trusted harness',
  '        run: |',
  '          set -euo pipefail',
  '          TRUSTED_DIR="${RUNNER_TEMP}/muse-trusted-test"',
  '          chmod -R u+w "$TRUSTED_DIR" 2>/dev/null || true',
  '          rm -rf "$TRUSTED_DIR" && mkdir -p "$TRUSTED_DIR"',
  '          BASE_SHA="${{ github.event_name == \'pull_request\' && github.event.pull_request.base.sha || github.event.before }}"',
  '          if [[ "$BASE_SHA" =~ ^[0-9a-fA-F]{40}$ ]] && [[ "$BASE_SHA" != "0000000000000000000000000000000000000000" ]] && git cat-file -e "${BASE_SHA}:trusted-harness/run-harness.cjs" 2>/dev/null; then',
  '            git archive "$BASE_SHA" trusted-harness team/contract team/codegen team/dashboard team/golden team/oracle team/lib/gate-policy.cjs team/required-files.json team/dashboard-required.json | tar -x -C "$TRUSTED_DIR"',
  '            echo "HARNESS_SOURCE=trusted_base_ref" >> "$GITHUB_ENV"',
  '          else',
  '            if [[ "$BASE_SHA" =~ ^[0-9a-fA-F]{40}$ ]] && [[ "$BASE_SHA" != "0000000000000000000000000000000000000000" ]]; then',
  '              if git log -1 --format=%H "$BASE_SHA" -- trusted-harness/run-harness.cjs | grep -q .; then',
  '                echo "Trusted harness existed in base history but is missing at base tip" >&2',
  '                exit 1',
  '              fi',
  '            fi',
  '            tar -cf - trusted-harness team/contract team/codegen team/dashboard team/golden team/oracle team/lib/gate-policy.cjs team/required-files.json team/dashboard-required.json | tar -x -C "$TRUSTED_DIR"',
  '            echo "HARNESS_SOURCE=trusted_out_of_tree" >> "$GITHUB_ENV"',
  '          fi',
  '          chmod -R a-w "$TRUSTED_DIR"',
  '          echo "TRUSTED_DIR=$TRUSTED_DIR" >> "$GITHUB_ENV"',
  '      - name: Run authoritative out-of-tree harness',
  '        run: |',
  '          HEAD_SHA="$(git rev-parse HEAD)"',
  '          node "${TRUSTED_DIR}/trusted-harness/run-harness.cjs" \\',
  '            --mode full \\',
  '            --candidate "$GITHUB_WORKSPACE" \\',
  '            --head-sha "$HEAD_SHA" \\',
  '            --harness-source "$HARNESS_SOURCE" \\',
  '            --events "${RUNNER_TEMP}/harness-events.ndjson"',
  '      - name: Verify authoritative structured-event stream',
  '        run: |',
  '          HEAD_SHA="$(git rev-parse HEAD)"',
  '          node "${TRUSTED_DIR}/trusted-harness/verify-events.cjs" \\',
  '            --mode full \\',
  '            --events "${RUNNER_TEMP}/harness-events.ndjson" \\',
  '            --expected-head-sha "$HEAD_SHA"',
  '      - name: Rebuild schemas and dashboard bundle byte-for-byte check',
  '        run: |',
  '          set -euo pipefail',
  '          BEFORE_HASH="$(sha256sum team/board.schema.json team/registry.schema.json team/harness-event.schema.json team/contract/compiled-validators.gen.cjs public/team.html dist/team.html)"',
  '          node team/codegen/generate.cjs',
  '          npm run build',
  '          AFTER_HASH="$(sha256sum team/board.schema.json team/registry.schema.json team/harness-event.schema.json team/contract/compiled-validators.gen.cjs public/team.html dist/team.html)"',
  '          test "$BEFORE_HASH" = "$AFTER_HASH"',
  '          test -z "$(git status --porcelain)"',
  '      - name: Run full repository suite and multi-timezone checks',
  '        run: |',
  '          TZ=UTC npm test',
  '          TZ=Asia/Saigon node team/team-gate.cjs',
  '',
].join('\n');

function workflowOk(text) {
  if (typeof text !== 'string') return false;
  const norm = text.replace(/\r\n|\r/g, '\n').replace(/\n+$/, '\n');
  return norm === EXPECTED_WORKFLOW;
}

const REQUIRED_OWNERS = Object.freeze([
  '/SAFETY-CONTRACT.md',
  '/.gitattributes',
  '/trusted-harness/',
  '/team/',
  '/tests/team-*.test.cjs',
  '/public/team.html',
  '/dist/team.html',
  '/.github/workflows/',
  '/.github/CODEOWNERS',
  '/package.json',
  '/package-lock.json',
]);

function ownersOk(text) {
  if (typeof text !== 'string') return false;
  const entries = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (entries.length !== REQUIRED_OWNERS.length) return false;
  return REQUIRED_OWNERS.every((p) => entries.filter((l) => l === p + ' @mrbit4578').length === 1);
}

const LEGACY_TEST = 'node tests/kaizen_verification.test.js && node --test tests/muse-gateway.test.js tests/connect-flow.test.js tests/accounts-auth.test.js tests/accounts-check-ratelimit.test.js tests/router.test.js tests/vps-service.test.js tests/image-prompt.test.js tests/video-drama.test.js tests/upstream-audit-kaizen.test.js';
const EXPECTED_BUILD = 'node team/codegen/generate.cjs && node -e "const fs=require(\'fs\'); fs.cpSync(\'public\',\'dist\',{recursive:true}); console.log(\'Build completed: public assets copied to dist\')"';

function packageOk(pkg) {
  const scripts = pkg && typeof pkg === 'object' ? pkg.scripts : null;
  if (!scripts || typeof scripts !== 'object') return false;
  const forbiddenLifecycle = [
    'pretest',
    'posttest',
    'pretest:team',
    'posttest:team',
    'prebuild',
    'postbuild',
    'precodegen:team',
    'postcodegen:team',
  ];
  return Boolean(
    scripts.test === LEGACY_TEST + ' && npm run test:team' &&
    scripts['test:team'] === 'node team/team-gate.cjs' &&
    scripts.build === EXPECTED_BUILD &&
    scripts['codegen:team'] === 'node team/codegen/generate.cjs' &&
    scripts['test:mutations'] === 'node team/mutations/run-mutations.cjs' &&
    forbiddenLifecycle.every((key) => !Object.prototype.hasOwnProperty.call(scripts, key)),
  );
}

const BASELINE = Object.freeze({
  required: Object.freeze([
    'SAFETY-CONTRACT.md',
    '.gitattributes',
    '.github/CODEOWNERS',
    '.github/workflows/team-ci.yml',
    'package.json',
    'team/board.json',
    'team/registry.json',
    'team/board.example.json',
    'team/registry.example.json',
    'team/board.schema.json',
    'team/registry.schema.json',
    'team/harness-event.schema.json',
    'team/contract/spec.cjs',
    'team/contract/strict-json.cjs',
    'team/contract/primitives.cjs',
    'team/contract/secret-scan.cjs',
    'team/contract/compiled-validators.gen.cjs',
    'team/contract/index.cjs',
    'team/contract/persist.cjs',
    'team/codegen/generate.cjs',
    'team/codegen/build-dashboard.cjs',
    'team/dashboard/template.html',
    'team/dashboard/client.cjs',
    'team/golden/corpus.json',
    'team/oracle/property-oracle.cjs',
    'team/mutations/definitions.cjs',
    'team/mutations/run-mutations.cjs',
    'team/lib/board.cjs',
    'team/lib/gate-policy.cjs',
    'team/required-files.json',
    'team/team-gate.cjs',
    'trusted-harness/candidate-worker.cjs',
    'trusted-harness/run-harness.cjs',
    'trusted-harness/verify-events.cjs',
    'tests/team-board.test.cjs',
    'tests/team-contract-strict-json.test.cjs',
    'tests/team-golden-property.test.cjs',
    'tests/team-live-validate.test.cjs',
    'tests/team-secret-scan.test.cjs',
    'tests/team-gate.test.cjs',
    'tests/team-p1-regressions.test.cjs',
  ]),
  tests: Object.freeze([
    'tests/team-board.test.cjs',
    'tests/team-contract-strict-json.test.cjs',
    'tests/team-golden-property.test.cjs',
    'tests/team-live-validate.test.cjs',
    'tests/team-secret-scan.test.cjs',
    'tests/team-gate.test.cjs',
    'tests/team-p1-regressions.test.cjs',
  ]),
  dashboard: Object.freeze([
    'team/dashboard-required.json',
    'public/team.html',
    'dist/team.html',
    'tests/team-dashboard-required.test.cjs',
    'tests/team-dashboard.test.cjs',
  ]),
});

const REQUIRED_TEST_MARKERS = Object.freeze({
  'tests/team-board.test.cjs': Object.freeze(['validateBoard', 'confirmDone', 'replayCommands', 'prepareOperation']),
  'tests/team-contract-strict-json.test.cjs': Object.freeze(['parseJsonStrict', 'compiled', 'runCodegen']),
  'tests/team-golden-property.test.cjs': Object.freeze(['corpus.json', 'runPropertySuite']),
  'tests/team-live-validate.test.cjs': Object.freeze(['parseLivePairStrict', 'validateLivePair']),
  'tests/team-secret-scan.test.cjs': Object.freeze(['scanRawContentDetailed', 'scanJsonValue', 'workflowOk']),
  'tests/team-gate.test.cjs': Object.freeze(['run-harness.cjs', 'verify-events.cjs', 'tapOutputOk']),
  'tests/team-p1-regressions.test.cjs': Object.freeze(['Module._load', 'persistBoardAtomic', 'STALE_BASE_REVISION', 'classifyTapOutcome']),
  'tests/team-dashboard.test.cjs': Object.freeze(['bootDashboard', 'buildDashboardBundleString']),
  'tests/team-dashboard-required.test.cjs': Object.freeze(['EXPECTED', 'dashboard-required.json']),
});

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
  for (let idx = 0; idx < nums.length; idx += 1) {
    if (nums[idx] !== idx + 1) return false;
  }
  const summary = {};
  for (const m of norm.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) {
    summary[m[1]] = Number(m[2]);
  }
  return (
    summary.tests === total &&
    summary.pass === total &&
    summary.fail === 0 &&
    summary.cancelled === 0 &&
    summary.skipped === 0 &&
    summary.todo === 0
  );
}

module.exports = {
  EXPECTED_WORKFLOW,
  REQUIRED_OWNERS,
  BASELINE,
  REQUIRED_TEST_MARKERS,
  workflowOk,
  ownersOk,
  packageOk,
  tapOutputOk,
};
