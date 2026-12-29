'use strict';
/**
 * Team board core — THIN consumer of the single shared contract engine
 * (`team/contract/index.cjs`). All transition rules, strict RFC3339 parsing,
 * scope canonicalization, secret scanning, history replay, and atomic
 * prepare -> validate -> commit execution live in `team/contract/`.
 */

const contract = require('../contract/index.cjs');
const persist = require('../contract/persist.cjs');

module.exports = {
  STATUSES: contract.STATUSES,
  TRANSITION_TABLE: contract.TRANSITION_TABLE,
  TRANSITIONS: contract.TRANSITIONS_BY_FROM,
  ContractError: contract.ContractError,
  canonicalScopeEntry: contract.canonicalScopeEntry,
  scopeKey: contract.scopeKey,
  scopeKeys: contract.scopeKeys,
  scopeOverlap: contract.scopeOverlap,
  parseRfc3339: contract.parseRfc3339,
  parseNow: contract.parseNow,
  leaseExpired: contract.leaseExpired,
  reservesScope: contract.reservesScope,
  getBoardRevision: contract.getBoardRevision,
  requireExactlyOneLead: contract.requireExactlyOneLead,
  validateBoard: contract.validateBoard,
  claimTask: contract.claimTask,
  heartbeat: contract.heartbeat,
  transition: contract.transition,
  confirmDone: contract.confirmDone,
  prepareOperation: contract.prepareOperation,
  validatePrepared: contract.validatePrepared,
  commitPrepared: contract.commitPrepared,
  executeOperation: contract.executeOperation,
  replayCommands: contract.replayCommands,
  replayTaskHistory: contract.replayTaskHistory,
  parseBoardStrict: contract.parseBoardStrict,
  parseJsonStrict: contract.parseJsonStrict,
  MAX_PERSIST_BYTES: persist.MAX_PERSIST_BYTES,
  serializeBoardCanonical: persist.serializeBoardCanonical,
  persistBoardAtomic: persist.persistBoardAtomic,
  loadPersistedBoard: persist.loadPersistedBoard,
  executeAndPersistOperation: persist.executeAndPersistOperation,
};
