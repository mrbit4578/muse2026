'use strict';
/**
 * Deterministic Contract Codegen (Requirement 6 / I5):
 * Generates from team/contract/spec.cjs:
 *  1. team/board.schema.json
 *  2. team/registry.schema.json
 *  3. team/harness-event.schema.json
 *  4. team/contract/compiled-validators.gen.cjs
 * And (when build-dashboard.cjs is present) regenerates/checks:
 *  5. public/team.html
 *  6. dist/team.html
 *
 * Zero runtime generic JSON Schema interpreter is generated or used.
 * Pass `--check` to verify byte-for-byte identity with zero working-tree drift.
 */

const fs = require('node:fs');
const path = require('node:path');
const spec = require('../contract/spec.cjs');
const { canonicalJson } = require('../contract/strict-json.cjs');

const DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema';

function fieldToJsonSchema(fieldSpec, entitySpecs) {
  if (fieldSpec.ref) {
    return entityToJsonSchema(entitySpecs[fieldSpec.ref], entitySpecs, false);
  }
  const out = {};
  if (fieldSpec.type !== undefined) {
    out.type = Array.isArray(fieldSpec.type) ? [...fieldSpec.type] : fieldSpec.type;
  }
  if (fieldSpec.constVal !== undefined) out.const = fieldSpec.constVal;
  if (fieldSpec.enum !== undefined) out.enum = [...fieldSpec.enum];
  if (fieldSpec.pattern !== undefined) out.pattern = fieldSpec.pattern;
  if (fieldSpec.format !== undefined) out.format = fieldSpec.format;
  if (fieldSpec.minLength !== undefined) out.minLength = fieldSpec.minLength;
  if (fieldSpec.minimum !== undefined) out.minimum = fieldSpec.minimum;
  if (fieldSpec.exclusiveMinimum !== undefined) out.exclusiveMinimum = fieldSpec.exclusiveMinimum;
  if (fieldSpec.minItems !== undefined) out.minItems = fieldSpec.minItems;
  if (fieldSpec.uniqueItems !== undefined) out.uniqueItems = fieldSpec.uniqueItems;
  if (fieldSpec.items !== undefined) out.items = fieldToJsonSchema(fieldSpec.items, entitySpecs);
  if (fieldSpec.itemsRef !== undefined) {
    out.items = entityToJsonSchema(entitySpecs[fieldSpec.itemsRef], entitySpecs, false);
  }
  return out;
}

function entityToJsonSchema(entitySpec, entitySpecs, isRoot) {
  const schema = {};
  if (isRoot) {
    schema.$schema = DRAFT_2020_12;
    if (entitySpec.title) schema.title = entitySpec.title;
  }
  schema.type = 'object';
  if (entitySpec.closed) schema.additionalProperties = false;
  if (entitySpec.required && entitySpec.required.length > 0) {
    schema.required = [...entitySpec.required];
  }
  const props = {};
  for (const key of Object.keys(entitySpec.fields).sort()) {
    props[key] = fieldToJsonSchema(entitySpec.fields[key], entitySpecs);
  }
  schema.properties = props;
  return schema;
}

function buildBoardJsonSchema() {
  const base = entityToJsonSchema(spec.ENTITY_SPECS.board, spec.ENTITY_SPECS, true);
  base.properties.tasks.items.allOf = [
    {
      if: {
        properties: { status: { enum: ['backlog', 'ready', 'done'] } },
        required: ['status'],
      },
      then: {
        properties: { leaseUntil: { type: 'null' } },
      },
    },
    {
      if: {
        properties: { status: { enum: ['backlog', 'ready'] } },
        required: ['status'],
      },
      then: {
        properties: { owner: { type: 'null' } },
      },
    },
    {
      if: {
        properties: { status: { const: 'done' } },
        required: ['status'],
      },
      then: {
        required: ['leaseUntil', 'owner', 'history', 'confirmedBy', 'confirmedAt', 'selfConfirmed'],
        properties: {
          owner: { type: 'string', pattern: spec.PATTERNS.agentId },
          history: { type: 'array', minItems: 4 },
          confirmedBy: { type: 'string', pattern: spec.PATTERNS.agentId },
        },
      },
    },
    {
      if: {
        properties: { status: { enum: [...spec.ACTIVE_STATUSES] } },
        required: ['status'],
      },
      then: {
        required: ['owner', 'leaseUntil'],
        properties: {
          owner: { type: 'string', pattern: spec.PATTERNS.agentId },
          leaseUntil: { type: 'string', format: 'date-time' },
        },
      },
    },
    {
      if: {
        properties: { status: { const: 'blocked' } },
        required: ['status'],
      },
      then: {
        required: ['owner'],
        properties: {
          owner: { type: 'string', pattern: spec.PATTERNS.agentId },
        },
      },
    },
    {
      if: {
        properties: { status: { enum: ['review', 'done'] } },
        required: ['status'],
      },
      then: {
        required: ['handoff'],
        properties: {
          handoff: {
            type: 'object',
            required: [...spec.HANDOFF_REQUIRED_FIELDS],
            properties: {
              summary: { type: 'string', pattern: spec.PATTERNS.nonWhitespace },
              evidence: { type: 'string', pattern: spec.PATTERNS.nonWhitespace },
              nextStep: { type: 'string', pattern: spec.PATTERNS.nonWhitespace },
            },
          },
        },
      },
    },
  ];
  return canonicalJson(base, 2) + '\n';
}

function buildRegistryJsonSchema() {
  const base = entityToJsonSchema(spec.ENTITY_SPECS.registry, spec.ENTITY_SPECS, true);
  return canonicalJson(base, 2) + '\n';
}

function buildHarnessEventJsonSchema() {
  const base = entityToJsonSchema(spec.ENTITY_SPECS.harnessEvent, spec.ENTITY_SPECS, true);
  base.allOf = [
    {
      if: {
        properties: { eventType: { const: 'run_summary' } },
        required: ['eventType'],
      },
      then: {
        required: ['expectedCheckCount', 'observedCheckCount', 'passedCount', 'failedCount'],
      },
    },
  ];
  return canonicalJson(base, 2) + '\n';
}

function buildCompiledValidatorsSource() {
  const lines = [];
  lines.push("'use strict';");
  lines.push('// @generated by team/codegen/generate.cjs from team/contract/spec.cjs');
  lines.push('// DO NOT EDIT BY HAND — CI enforces zero regeneration diff (I5).');
  lines.push('// Direct compiled structural validators: zero runtime generic schema interpreter.');
  lines.push('');
  lines.push("const { hasLoneSurrogate } = require('./strict-json.cjs');");
  lines.push("const { canonicalScopeEntry, scopeKey, parseRfc3339 } = require('./primitives.cjs');");
  lines.push('');

  // Emit precompiled regex & set constants
  const regexMap = new Map();
  let regexCounter = 0;
  function getRegexIdent(patternSource) {
    if (!regexMap.has(patternSource)) {
      regexCounter += 1;
      regexMap.set(patternSource, `RE_${regexCounter}`);
    }
    return regexMap.get(patternSource);
  }

  const enumMap = new Map();
  let enumCounter = 0;
  function getEnumIdent(values) {
    const key = JSON.stringify(values);
    if (!enumMap.has(key)) {
      enumCounter += 1;
      enumMap.set(key, { ident: `ENUM_${enumCounter}`, values });
    }
    return enumMap.get(key).ident;
  }

  // Pre-collect regexes and enums in deterministic entity/field order
  const entityNames = Object.keys(spec.ENTITY_SPECS);
  function collectField(f) {
    if (!f) return;
    if (f.pattern !== undefined) getRegexIdent(f.pattern);
    if (f.enum !== undefined) getEnumIdent(f.enum);
    if (f.items !== undefined) collectField(f.items);
  }
  for (const eName of entityNames) {
    const ent = spec.ENTITY_SPECS[eName];
    for (const fName of Object.keys(ent.fields)) {
      collectField(ent.fields[fName]);
    }
  }

  for (const [patternSource, ident] of regexMap.entries()) {
    lines.push(`const ${ident} = new RegExp(${JSON.stringify(patternSource)}, 'u');`);
  }
  for (const { ident, values } of enumMap.values()) {
    lines.push(`const ${ident} = new Set(${JSON.stringify(values)});`);
  }
  for (const eName of entityNames) {
    const allowedKeys = Object.keys(spec.ENTITY_SPECS[eName].fields);
    lines.push(`const KEYS_${eName} = new Set(${JSON.stringify(allowedKeys)});`);
  }

  lines.push('');
  lines.push('function isPlainObj(v) {');
  lines.push('  return Boolean(v) && typeof v === \'object\' && !Array.isArray(v);');
  lines.push('}');
  lines.push('function validStr(v) {');
  lines.push('  return typeof v === \'string\' && !hasLoneSurrogate(v);');
  lines.push('}');
  lines.push('function fail(code, field) {');
  lines.push('  return { ok: false, code, field };');
  lines.push('}');
  lines.push('const OK = Object.freeze({ ok: true, code: \'OK\', field: null });');
  lines.push('');

  function emitValueCheck(expr, fieldSpec, fieldLabel, indent, entityName, propName) {
    const pad = ' '.repeat(indent);
    if (fieldSpec.ref) {
      lines.push(`${pad}{`);
      lines.push(`${pad}  const sub = validate_${fieldSpec.ref}(${expr}, ${JSON.stringify(fieldLabel)}, opts);`);
      lines.push(`${pad}  if (!sub.ok) return sub;`);
      lines.push(`${pad}}`);
      return;
    }

    const types = Array.isArray(fieldSpec.type) ? fieldSpec.type : [fieldSpec.type];
    const allowsNull = types.includes('null');
    const nonNullTypes = types.filter((t) => t !== 'null');

    if (allowsNull) {
      lines.push(`${pad}if (${expr} !== null) {`);
    }
    const innerPad = allowsNull ? pad + '  ' : pad;

    if (nonNullTypes.length === 1) {
      const t = nonNullTypes[0];
      if (t === 'string') {
        lines.push(`${innerPad}if (!validStr(${expr})) return fail('WRONG_TYPE', ${JSON.stringify(fieldLabel)});`);
        if (fieldSpec.minLength !== undefined) {
          lines.push(`${innerPad}if ([...${expr}].length < ${fieldSpec.minLength}) return fail('MIN_LENGTH', ${JSON.stringify(fieldLabel)});`);
        }
        if (fieldSpec.enum !== undefined) {
          const eIdent = getEnumIdent(fieldSpec.enum);
          lines.push(`${innerPad}if (!${eIdent}.has(${expr})) return fail('INVALID_ENUM', ${JSON.stringify(fieldLabel)});`);
        }
        if (fieldSpec.pattern !== undefined) {
          const rIdent = getRegexIdent(fieldSpec.pattern);
          if (entityName === 'boardTask' && propName === 'scope.items') {
            // Canonical scope check + optional strict persisted canonical check
            lines.push(`${innerPad}if (canonicalScopeEntry(${expr}) === null) return fail('INVALID_SCOPE_ENTRY', ${JSON.stringify(fieldLabel)});`);
            lines.push(`${innerPad}if (opts && opts.requireCanonicalScope && (!${rIdent}.test(${expr}) || canonicalScopeEntry(${expr}) !== ${expr})) {`);
            lines.push(`${innerPad}  return fail('NON_CANONICAL_SCOPE_ENTRY', ${JSON.stringify(fieldLabel)});`);
            lines.push(`${innerPad}}`);
          } else {
            lines.push(`${innerPad}if (!${rIdent}.test(${expr})) return fail('PATTERN_MISMATCH', ${JSON.stringify(fieldLabel)});`);
          }
        }
        if (fieldSpec.format === 'date-time') {
          lines.push(`${innerPad}if (!Number.isFinite(parseRfc3339(${expr}))) return fail('INVALID_RFC3339', ${JSON.stringify(fieldLabel)});`);
        }
      } else if (t === 'integer') {
        lines.push(`${innerPad}if (typeof ${expr} !== 'number' || !Number.isInteger(${expr})) return fail('WRONG_TYPE', ${JSON.stringify(fieldLabel)});`);
        if (fieldSpec.constVal !== undefined) {
          lines.push(`${innerPad}if (${expr} !== ${JSON.stringify(fieldSpec.constVal)}) return fail('CONST_MISMATCH', ${JSON.stringify(fieldLabel)});`);
        }
        if (fieldSpec.minimum !== undefined) {
          lines.push(`${innerPad}if (${expr} < ${fieldSpec.minimum}) return fail('BELOW_MINIMUM', ${JSON.stringify(fieldLabel)});`);
        }
      } else if (t === 'number') {
        lines.push(`${innerPad}if (typeof ${expr} !== 'number' || !Number.isFinite(${expr})) return fail('WRONG_TYPE', ${JSON.stringify(fieldLabel)});`);
        if (fieldSpec.exclusiveMinimum !== undefined) {
          lines.push(`${innerPad}if (${expr} <= ${fieldSpec.exclusiveMinimum}) return fail('BELOW_EXCLUSIVE_MIN', ${JSON.stringify(fieldLabel)});`);
        }
      } else if (t === 'boolean') {
        lines.push(`${innerPad}if (typeof ${expr} !== 'boolean') return fail('WRONG_TYPE', ${JSON.stringify(fieldLabel)});`);
        if (fieldSpec.constVal !== undefined) {
          lines.push(`${innerPad}if (${expr} !== ${JSON.stringify(fieldSpec.constVal)}) return fail('CONST_MISMATCH', ${JSON.stringify(fieldLabel)});`);
        }
      } else if (t === 'array') {
        lines.push(`${innerPad}if (!Array.isArray(${expr})) return fail('WRONG_TYPE', ${JSON.stringify(fieldLabel)});`);
        if (fieldSpec.minItems !== undefined) {
          lines.push(`${innerPad}if (${expr}.length < ${fieldSpec.minItems}) return fail('MIN_ITEMS', ${JSON.stringify(fieldLabel)});`);
        }
        if (fieldSpec.itemsRef !== undefined) {
          lines.push(`${innerPad}for (let idx = 0; idx < ${expr}.length; idx += 1) {`);
          lines.push(`${innerPad}  const sub = validate_${fieldSpec.itemsRef}(${expr}[idx], ${JSON.stringify(fieldLabel + '[]')}, opts);`);
          lines.push(`${innerPad}  if (!sub.ok) return sub;`);
          lines.push(`${innerPad}}`);
        } else if (fieldSpec.items !== undefined) {
          lines.push(`${innerPad}for (let idx = 0; idx < ${expr}.length; idx += 1) {`);
          lines.push(`${innerPad}  const item = ${expr}[idx];`);
          emitValueCheck('item', fieldSpec.items, fieldLabel + '[]', (allowsNull ? indent + 4 : indent + 2), entityName, propName + '.items');
          lines.push(`${innerPad}}`);
          if (fieldSpec.uniqueItems && entityName === 'boardTask' && propName === 'scope') {
            lines.push(`${innerPad}{`);
            lines.push(`${innerPad}  const seenScope = new Set();`);
            lines.push(`${innerPad}  for (let idx = 0; idx < ${expr}.length; idx += 1) {`);
            lines.push(`${innerPad}    const sk = scopeKey(${expr}[idx]);`);
            lines.push(`${innerPad}    if (sk === null) return fail('INVALID_SCOPE_ENTRY', ${JSON.stringify(fieldLabel + '[]')});`);
            lines.push(`${innerPad}    if (seenScope.has(sk)) return fail('DUPLICATE_SCOPE_ENTRY', ${JSON.stringify(fieldLabel)});`);
            lines.push(`${innerPad}    seenScope.add(sk);`);
            lines.push(`${innerPad}  }`);
            lines.push(`${innerPad}}`);
          }
        }
      }
    } else {
      // Multi-type union such as ['number', 'string'] for command.now
      const checks = nonNullTypes.map((t) => {
        if (t === 'number') return `(typeof ${expr} === 'number' && Number.isFinite(${expr}))`;
        if (t === 'string') return `validStr(${expr})`;
        return `typeof ${expr} === ${JSON.stringify(t)}`;
      });
      lines.push(`${innerPad}if (!(${checks.join(' || ')})) return fail('WRONG_TYPE', ${JSON.stringify(fieldLabel)});`);
    }

    if (allowsNull) {
      lines.push(`${pad}}`);
    }
  }

  for (const eName of entityNames) {
    const ent = spec.ENTITY_SPECS[eName];
    lines.push(`function validate_${eName}(value, basePath, opts) {`);
    lines.push(`  const pathLabel = basePath || ${JSON.stringify(eName)};`);
    lines.push('  if (!isPlainObj(value)) return fail(\'EXPECTED_OBJECT\', pathLabel);');
    lines.push('  const ownKeys = Object.getOwnPropertyNames(value);');
    if (ent.closed) {
      lines.push('  for (let i = 0; i < ownKeys.length; i += 1) {');
      lines.push('    const k = ownKeys[i];');
      lines.push('    if (hasLoneSurrogate(k)) return fail(\'INVALID_SURROGATE_KEY\', pathLabel);');
      lines.push(`    if (!KEYS_${eName}.has(k)) return fail('UNKNOWN_FIELD', pathLabel);`);
      lines.push('  }');
    }
    for (const reqField of ent.required) {
      lines.push(`  if (!Object.prototype.hasOwnProperty.call(value, ${JSON.stringify(reqField)}) || value[${JSON.stringify(reqField)}] === undefined) {`);
      lines.push(`    return fail('MISSING_REQUIRED_FIELD', pathLabel + '.${reqField}');`);
      lines.push('  }');
    }
    for (const fName of Object.keys(ent.fields)) {
      const fSpec = ent.fields[fName];
      lines.push(`  if (Object.prototype.hasOwnProperty.call(value, ${JSON.stringify(fName)}) && value[${JSON.stringify(fName)}] !== undefined) {`);
      lines.push(`    const v_${fName} = value[${JSON.stringify(fName)}];`);
      emitValueCheck(`v_${fName}`, fSpec, `${eName}.${fName}`, 4, eName, fName);
      lines.push('  }');
    }
    if (eName === 'harnessEvent') {
      lines.push('  if (value.eventType === \'run_summary\') {');
      lines.push('    for (const sf of [\'expectedCheckCount\', \'observedCheckCount\', \'passedCount\', \'failedCount\']) {');
      lines.push('      if (!Object.prototype.hasOwnProperty.call(value, sf) || value[sf] === undefined) {');
      lines.push('        return fail(\'MISSING_SUMMARY_COUNT\', \'harnessEvent.\' + sf);');
      lines.push('      }');
      lines.push('    }');
      lines.push('  }');
    }
    lines.push('  return OK;');
    lines.push('}');
    lines.push('');
  }

  lines.push('module.exports = {');
  lines.push('  validateBoardStruct: (v, opts) => validate_board(v, \'board\', opts),');
  lines.push('  validateBoardTaskStruct: (v, opts) => validate_boardTask(v, \'boardTask\', opts),');
  lines.push('  validateHandoffStruct: (v, opts) => validate_handoff(v, \'handoff\', opts),');
  lines.push('  validateHistoryEventStruct: (v, opts) => validate_historyEvent(v, \'historyEvent\', opts),');
  lines.push('  validateRegistryStruct: (v, opts) => validate_registry(v, \'registry\', opts),');
  lines.push('  validateCommandStruct: (v, opts) => validate_command(v, \'command\', opts),');
  lines.push('  validateHarnessEventStruct: (v, opts) => validate_harnessEvent(v, \'harnessEvent\', opts),');
  lines.push('};');
  lines.push('');

  return lines.join('\n');
}

function computeGeneratedFiles() {
  return [
    { rel: 'team/board.schema.json', content: buildBoardJsonSchema() },
    { rel: 'team/registry.schema.json', content: buildRegistryJsonSchema() },
    { rel: 'team/harness-event.schema.json', content: buildHarnessEventJsonSchema() },
    { rel: 'team/contract/compiled-validators.gen.cjs', content: buildCompiledValidatorsSource() },
  ];
}

function runCodegen(rootDir, options) {
  const opts = options || {};
  const checkOnly = Boolean(opts.check);
  const artifacts = computeGeneratedFiles();

  // Include dashboard bundle artifacts when build-dashboard.cjs is present
  const dashBuilderPath = path.join(rootDir, 'team', 'codegen', 'build-dashboard.cjs');
  if (!opts.skipDashboard && fs.existsSync(dashBuilderPath)) {
    const { buildDashboardBundleString } = require(dashBuilderPath);
    const html = buildDashboardBundleString(rootDir);
    artifacts.push({ rel: 'public/team.html', content: html });
    artifacts.push({ rel: 'dist/team.html', content: html });
  }

  const drifted = [];
  for (const art of artifacts) {
    const target = path.join(rootDir, art.rel);
    const expectedBuf = Buffer.from(art.content, 'utf8');
    let currentBuf = null;
    if (fs.existsSync(target)) {
      currentBuf = fs.readFileSync(target);
    }
    const same = currentBuf !== null && Buffer.compare(currentBuf, expectedBuf) === 0;
    if (!same) {
      drifted.push(art.rel);
      if (!checkOnly) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, expectedBuf);
      }
    }
  }

  return {
    ok: !checkOnly || drifted.length === 0,
    drifted,
    checkedCount: artifacts.length,
  };
}

if (require.main === module) {
  const rootDir = path.resolve(__dirname, '..', '..');
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const skipDashboard = args.includes('--schemas-only');
  const res = runCodegen(rootDir, { check, skipDashboard });
  if (!res.ok) {
    console.error('Codegen drift detected in: ' + res.drifted.join(', '));
    process.exitCode = 1;
  }
}

module.exports = {
  buildBoardJsonSchema,
  buildRegistryJsonSchema,
  buildHarnessEventJsonSchema,
  buildCompiledValidatorsSource,
  computeGeneratedFiles,
  runCodegen,
};
