'use strict';
/**
 * Independent Structured-Event Stream Verifier (Requirement 7 / I7).
 * Validates the NDJSON event stream emitted by `trusted-harness/run-harness.cjs`:
 *  - strict UTF-8 & no standalone CR spoofing
 *  - every line parses via `parseHarnessEventStrict` (strict JSON + closed
 *    compiled schema + secret scan)
 *  - contiguous sequence numbers 1..N
 *  - every event matches `--expected-head-sha`
 *  - exact 1-to-1 match of `check_result` checkId/invariantId against the
 *    pinned required catalog (`HARNESS_PREFLIGHT_CHECKS` or `HARNESS_FULL_CHECKS`)
 *  - full mode covers all 7 invariants I1..I7
 *  - single trailing `run_summary` event with exact counts
 *  - every event has `verdict === "pass"`
 *
 * Fails closed (exit 1 / ok: false) on any missing, malformed, extra,
 * out-of-order, mismatched, or failing event.
 */

const fs = require('node:fs');
const path = require('node:path');
const contract = require(path.join(__dirname, '..', 'team', 'contract', 'index.cjs'));

function verifyEventStreamBytes(rawBytesOrString, options) {
  const opts = options || {};
  const mode = opts.mode || 'full';
  if (mode !== 'preflight' && mode !== 'full') {
    return { ok: false, code: 'INVALID_MODE' };
  }
  const expectedSha = typeof opts.expectedHeadSha === 'string' ? opts.expectedHeadSha.toLowerCase() : '';
  if (!/^[a-f0-9]{40}$/.test(expectedSha)) {
    return { ok: false, code: 'INVALID_EXPECTED_SHA' };
  }

  let text;
  if (typeof rawBytesOrString === 'string') {
    text = rawBytesOrString;
  } else if (Buffer.isBuffer(rawBytesOrString) || rawBytesOrString instanceof Uint8Array) {
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(rawBytesOrString);
    } catch (_) {
      return { ok: false, code: 'INVALID_UTF8_STREAM' };
    }
  } else {
    return { ok: false, code: 'INVALID_STREAM_INPUT' };
  }

  if (text.length > 0 && text.charCodeAt(0) === 0xFEFF) {
    return { ok: false, code: 'STREAM_HAS_BOM' };
  }
  const norm = text.replace(/\r\n/g, '\n');
  if (norm.includes('\r')) {
    return { ok: false, code: 'STANDALONE_CR_IN_STREAM' };
  }
  const trimmed = norm.endsWith('\n') ? norm.slice(0, -1) : norm;
  if (!trimmed) {
    return { ok: false, code: 'EMPTY_EVENT_STREAM' };
  }

  const lines = trimmed.split('\n');
  const requiredChecks = mode === 'preflight'
    ? contract.spec.HARNESS_PREFLIGHT_CHECKS
    : contract.spec.HARNESS_FULL_CHECKS;

  if (lines.length !== requiredChecks.length + 1) {
    return { ok: false, code: 'EVENT_COUNT_MISMATCH' };
  }

  const parsedEvents = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    let ev;
    try {
      ev = contract.parseHarnessEventStrict(lines[idx]);
    } catch (err) {
      return { ok: false, code: err && err.code ? err.code : 'MALFORMED_EVENT' };
    }
    if (ev.seq !== idx + 1) {
      return { ok: false, code: 'SEQUENCE_MISMATCH' };
    }
    if (ev.headSha !== expectedSha) {
      return { ok: false, code: 'HEAD_SHA_MISMATCH' };
    }
    parsedEvents.push(ev);
  }

  const checkEvents = parsedEvents.slice(0, requiredChecks.length);
  const summaryEvent = parsedEvents[requiredChecks.length];

  if (summaryEvent.eventType !== 'run_summary' || summaryEvent.checkId !== 'HARNESS-SUMMARY' || summaryEvent.invariantId !== 'ALL') {
    return { ok: false, code: 'INVALID_SUMMARY_ENVELOPE' };
  }

  const requiredMap = new Map(requiredChecks.map((c) => [c.checkId, c.invariantId]));
  const seenCheckIds = new Set();
  const seenInvariants = new Set();

  for (const ev of checkEvents) {
    if (ev.eventType !== 'check_result') {
      return { ok: false, code: 'UNEXPECTED_EVENT_TYPE' };
    }
    if (!requiredMap.has(ev.checkId)) {
      return { ok: false, code: 'UNKNOWN_CHECK_ID' };
    }
    if (seenCheckIds.has(ev.checkId)) {
      return { ok: false, code: 'DUPLICATE_CHECK_ID' };
    }
    if (requiredMap.get(ev.checkId) !== ev.invariantId) {
      return { ok: false, code: 'CHECK_INVARIANT_MISMATCH' };
    }
    seenCheckIds.add(ev.checkId);
    seenInvariants.add(ev.invariantId);
  }

  if (seenCheckIds.size !== requiredChecks.length) {
    return { ok: false, code: 'MISSING_REQUIRED_CHECK' };
  }

  if (mode === 'full') {
    for (const inv of ['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'I7']) {
      if (!seenInvariants.has(inv)) {
        return { ok: false, code: 'MISSING_INVARIANT_COVERAGE' };
      }
    }
  }

  const observedPassed = checkEvents.filter((e) => e.verdict === 'pass').length;
  const observedFailed = checkEvents.length - observedPassed;

  if (
    summaryEvent.expectedCheckCount !== requiredChecks.length ||
    summaryEvent.observedCheckCount !== checkEvents.length ||
    summaryEvent.passedCount !== observedPassed ||
    summaryEvent.failedCount !== observedFailed
  ) {
    return { ok: false, code: 'SUMMARY_COUNT_MISMATCH' };
  }

  if (observedFailed > 0 || summaryEvent.verdict !== 'pass') {
    return { ok: false, code: 'NON_PASS_VERDICT' };
  }

  return {
    ok: true,
    code: 'VERIFIED',
    mode,
    headSha: expectedSha,
    checksVerified: checkEvents.length,
  };
}

function parseCliArgs(argv) {
  const out = { mode: 'full', events: null, expectedHeadSha: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--mode' && argv[i + 1]) out.mode = argv[++i];
    else if (a === '--events' && argv[i + 1]) out.events = argv[++i];
    else if (a === '--expected-head-sha' && argv[i + 1]) out.expectedHeadSha = argv[++i];
    else throw new Error('INVALID_VERIFY_ARG');
  }
  return out;
}

if (require.main === module) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (!args.events || !fs.existsSync(args.events)) {
      console.error('Structured event verification failed: MISSING_EVENT_FILE');
      process.exit(1);
    }
    const raw = fs.readFileSync(path.resolve(args.events));
    const verdict = verifyEventStreamBytes(raw, {
      mode: args.mode,
      expectedHeadSha: args.expectedHeadSha,
    });
    if (!verdict.ok) {
      console.error('Structured event verification failed: ' + verdict.code);
      process.exit(1);
    }
    process.stdout.write(
      `Verified ${verdict.checksVerified} structured events for head ${verdict.headSha} (${verdict.mode})\n`,
    );
  } catch (_) {
    console.error('Structured event verification failed: VERIFIER_ERROR');
    process.exit(1);
  }
}

module.exports = {
  verifyEventStreamBytes,
};
