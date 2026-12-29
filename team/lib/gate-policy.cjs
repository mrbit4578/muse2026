'use strict';
// Exact allowlist gate, zero dependencies: the workflow file must match one
// of the two reviewed texts byte-for-byte (modulo CRLF/trailing newline).
// Any weakening mutation -- if:false, contents:write, echo substitution,
// deleted deletion-gate, trigger narrowing, attacker action -- fails.
// The canonical two-job workflow is the only allowlisted text.
const EXPECTED_WORKFLOW = "name: team-ci\n\non:\n  pull_request:\n  push:\n    branches: [main]\n\npermissions:\n  contents: read\n\nconcurrency:\n  group: ${{ github.workflow }}-${{ github.ref }}\n  cancel-in-progress: true\n\njobs:\n  # Independent: a skip condition on either job leaves the other enforcing\n  # the exact allowlist. Neither job depends on the other's result.\n  policy:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 20\n      - name: Workflow and deletion policy\n        run: node team/team-gate.cjs --preflight\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 20\n      - name: Deletion gate\n        run: node team/team-gate.cjs --preflight\n      - run: node team/team-gate.cjs\n";
function workflowOk(text) {
  if (typeof text !== 'string') return false;
  const norm = text.replace(/\r\n|\r/g, '\n').replace(/\n+$/, '\n');
  return norm === EXPECTED_WORKFLOW;
}
const REQUIRED_OWNERS = ['/team/', '/tests/team-*.test.cjs', '/public/team.html', '/.github/workflows/', '/.github/CODEOWNERS', '/package.json', '/package-lock.json'];
function ownersOk(text) {
  const entries = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (entries.length !== REQUIRED_OWNERS.length) return false;
  return REQUIRED_OWNERS.every((p) => entries.filter((l) => l === p + ' @mrbit4578').length === 1);
}
const LEGACY_TEST = 'node tests/kaizen_verification.test.js && node --test tests/muse-gateway.test.js tests/connect-flow.test.js tests/accounts-auth.test.js tests/accounts-check-ratelimit.test.js tests/router.test.js tests/vps-service.test.js tests/image-prompt.test.js tests/video-drama.test.js tests/upstream-audit-kaizen.test.js';
function packageOk(pkg) {
  const scripts = pkg?.scripts;
  return Boolean(scripts && scripts.test === LEGACY_TEST + ' && npm run test:team'
    && scripts['test:team'] === 'node team/team-gate.cjs'
    && ['pretest', 'posttest', 'pretest:team', 'posttest:team'].every((key) => !Object.hasOwn(scripts, key)));
}
module.exports = { workflowOk, ownersOk, packageOk };
