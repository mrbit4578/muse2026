'use strict';
// Exact allowlist gate, zero dependencies: the workflow file must match one
// of the two reviewed texts byte-for-byte (modulo CRLF/trailing newline).
// Any weakening mutation -- if:false, contents:write, echo substitution,
// deleted deletion-gate, trigger narrowing, attacker action -- fails.
// The two-job text is the target; the path-filtered one-job text stays
// allowlisted until a workflow-scoped token can push the replacement.
const EXPECTED_WORKFLOWS = ["name: team-ci\n\non:\n  pull_request:\n  push:\n    branches: [main]\n\npermissions:\n  contents: read\n\nconcurrency:\n  group: ${{ github.workflow }}-${{ github.ref }}\n  cancel-in-progress: true\n\njobs:\n  # Independent: a skip condition on either job leaves the other enforcing\n  # the exact allowlist. Neither job depends on the other's result.\n  policy:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 20\n          cache: npm\n      - run: npm ci\n      - name: Workflow and deletion policy\n        run: node team/team-gate.cjs --preflight\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 20\n          cache: npm\n      - run: npm ci\n      - name: Deletion gate\n        run: node team/team-gate.cjs --preflight\n      - run: node team/team-gate.cjs\n", "name: team-ci\n\non:\n  pull_request:\n    paths:\n      - 'team/**'\n      - 'tests/team-*.test.cjs'\n      - 'public/team.html'\n      - 'package.json'\n      - '.github/workflows/team-ci.yml'\n      - '.github/CODEOWNERS'\n  push:\n    branches:\n      - main\n    paths:\n      - 'team/**'\n      - 'tests/team-*.test.cjs'\n      - 'public/team.html'\n      - 'package.json'\n      - '.github/workflows/team-ci.yml'\n      - '.github/CODEOWNERS'\n\npermissions:\n  contents: read\n\nconcurrency:\n  group: ${{ github.workflow }}-${{ github.ref }}\n  cancel-in-progress: true\n\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 20\n      - name: Deletion gate\n        run: |\n          for f in team/board.json team/registry.json tests/team-live-validate.test.cjs tests/team-secret-scan.test.cjs; do\n            test -f \"$f\" || { echo \"Missing required file: $f\" >&2; exit 1; }\n          done\n      - run: node --test tests/team-*.test.cjs\n"];
function workflowOk(text) {
  if (typeof text !== 'string') return false;
  const norm = text.replace(/\r\n/g, '\n').replace(/\n+$/, '\n');
  return EXPECTED_WORKFLOWS.includes(norm);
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
