'use strict';
/**
 * Atomic, Canonical Persisted Board Read/Write (P1-3 & P1-2 / I1, I4, I5, I6).
 * Node.js-only wrapper kept separate from pure browser-safe `index.cjs`.
 *
 * Guarantees:
 *  - `serializeBoardCanonical`: strictly validates board (incl. exactly one lead,
 *    revision >= 0, compiled closed contract, secret scan, canonical scopes,
 *    replayable history) and outputs deterministic canonical LF JSON + trailing LF.
 *  - `persistBoardAtomic`: validates before touching disk; writes to a unique
 *    temp file in the SAME directory (O_WRONLY | O_CREAT | O_EXCL, 0o600),
 *    writes full buffer, calls fsync (best-effort only if platform returns
 *    EINVAL/ENOTSUP/EBADF), rejects symlink targets, renames atomically, and
 *    unconditionally removes any temp file on failure (zero litter).
 *  - `loadPersistedBoard`: rejects symlinks, reads raw UTF-8 bytes, parses via
 *    strict JSON + compiled closed contract + exactly one lead, and rejects
 *    corrupted, truncated, CRLF-flipped, or non-canonical persisted files.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const contract = require('./index.cjs');

let tempCounter = 0;
const FSYNC_UNSUPPORTED_CODES = new Set(['EINVAL', 'ENOTSUP', 'EBADF', 'EOPNOTSUPP']);
const MAX_PERSIST_BYTES = contract.spec.JSON_LIMITS.maxBytes;

function serializeBoardCanonical(board, now = Date.now(), options) {
  const opts = options || {};
  if (!board || typeof board !== 'object' || Array.isArray(board)) {
    throw new contract.ContractError('INVALID_BOARD', 'contract', 'board', 'board must be a plain object');
  }
  contract.requireExactlyOneLead(board.agents, 'board.agents');
  const rev = contract.getBoardRevision(board);
  const candidate = contract.cloneJsonValue(board);
  if (!Object.prototype.hasOwnProperty.call(candidate, 'revision') || candidate.revision === undefined) {
    candidate.revision = rev;
  }
  const secretHit = contract.scanJsonValueDetailed(candidate);
  if (secretHit.detected) {
    throw new contract.ContractError('SECRET_DETECTED', 'secret_scan', 'board', 'secret-like value rejected (content withheld)');
  }
  const struct = contract.compiled.validateBoardStruct(candidate, {
    requireCanonicalScope: opts.requireCanonicalScope !== false,
  });
  if (!struct.ok) {
    throw new contract.ContractError(struct.code, 'contract', struct.field, `board failed compiled contract at ${struct.field}`);
  }
  const errors = contract.validateBoard(candidate, now, {
    requireVersion: opts.requireVersion !== false,
    requireCanonicalScope: opts.requireCanonicalScope !== false,
    requireRootHistory: opts.requireRootHistory !== false,
    allowActiveScopeConflicts: Boolean(opts.allowActiveScopeConflicts),
  });
  if (errors.length > 0) {
    throw new contract.ContractError('BOARD_INVARIANT_VIOLATION', 'contract', 'board', errors.join('; '));
  }
  const canonicalText = contract.canonicalJson(candidate, 2) + '\n';
  const byteLength = Buffer.byteLength(canonicalText, 'utf8');
  if (byteLength > MAX_PERSIST_BYTES) {
    throw new contract.ContractError(
      'MAX_SIZE_EXCEEDED',
      'persistence',
      '$',
      `serialized board exceeds maximum byte limit (${MAX_PERSIST_BYTES} bytes)`,
    );
  }
  return canonicalText;
}

function writeFullBuffer(fsImpl, fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = fsImpl.writeSync(fd, buf, offset, buf.length - offset);
    if (typeof written !== 'number' || written <= 0) {
      throw new contract.ContractError('PERSIST_SHORT_WRITE', 'persistence', '$', 'short write while persisting board');
    }
    offset += written;
  }
}

function fsyncBestEffort(fsImpl, fd, ignorePerm) {
  if (typeof fsImpl.fsyncSync !== 'function') return;
  try {
    fsImpl.fsyncSync(fd);
  } catch (err) {
    const code = err && err.code;
    if (FSYNC_UNSUPPORTED_CODES.has(code)) return;
    if (ignorePerm && (code === 'EACCES' || code === 'EPERM')) return;
    throw err;
  }
}

function safeUnlink(fsImpl, filePath) {
  if (!filePath) return;
  try {
    fsImpl.unlinkSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
  }
}

function persistBoardAtomic(filePath, board, options) {
  const opts = options || {};
  const fsImpl = opts._fs || fs;
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new contract.ContractError('INVALID_PERSIST_PATH', 'persistence', '$', 'persist path must be a non-empty string');
  }
  const resolved = path.resolve(filePath);
  const now = opts.now !== undefined ? opts.now : Date.now();
  // Validate strictly BEFORE creating any temp file or touching the filesystem
  const canonicalText = serializeBoardCanonical(board, now, opts);
  const buf = Buffer.from(canonicalText, 'utf8');

  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const dirStat = fsImpl.lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new contract.ContractError('INVALID_PERSIST_DIR', 'persistence', '$', 'persist directory must be a real directory');
  }

  // Reject symlink destination before write/rename
  try {
    const destStat = fsImpl.lstatSync(resolved);
    if (destStat.isSymbolicLink() || !destStat.isFile()) {
      throw new contract.ContractError('INVALID_PERSIST_TARGET', 'persistence', '$', 'persist target must be a regular file');
    }
  } catch (err) {
    if (err instanceof contract.ContractError) throw err;
    if (!err || err.code !== 'ENOENT') throw err;
  }

  tempCounter += 1;
  const nonce = crypto.randomBytes(8).toString('hex');
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${tempCounter}.${nonce}.tmp`);
  let fd = null;
  let renamed = false;
  const openFlags = (fsImpl.constants || fs.constants).O_WRONLY |
    (fsImpl.constants || fs.constants).O_CREAT |
    (fsImpl.constants || fs.constants).O_EXCL;

  try {
    fd = fsImpl.openSync(tmpPath, openFlags, 0o600);
    writeFullBuffer(fsImpl, fd, buf);
    fsyncBestEffort(fsImpl, fd, false);
    fsImpl.closeSync(fd);
    fd = null;

    // Re-check destination is not a symlink right before rename
    try {
      const destStatAfter = fsImpl.lstatSync(resolved);
      if (destStatAfter.isSymbolicLink() || !destStatAfter.isFile()) {
        throw new contract.ContractError('INVALID_PERSIST_TARGET', 'persistence', '$', 'persist target must be a regular file');
      }
    } catch (err) {
      if (err instanceof contract.ContractError) throw err;
      if (!err || err.code !== 'ENOENT') throw err;
    }

    fsImpl.renameSync(tmpPath, resolved);
    renamed = true;

    // Best-effort directory fsync so the directory entry rename is durable
    if (typeof fsImpl.openSync === 'function' && typeof fsImpl.fsyncSync === 'function') {
      let dirFd = null;
      try {
        dirFd = fsImpl.openSync(dir, (fsImpl.constants || fs.constants).O_RDONLY);
        fsyncBestEffort(fsImpl, dirFd, true);
      } catch (_) {
        // Directory fsync not supported on all filesystems/platforms
      } finally {
        if (dirFd !== null) {
          try { fsImpl.closeSync(dirFd); } catch (_) { /* ignore */ }
        }
      }
    }

    return {
      ok: true,
      bytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      revision: contract.getBoardRevision(board),
    };
  } catch (err) {
    if (fd !== null) {
      try { fsImpl.closeSync(fd); } catch (_) { /* ignore */ }
      fd = null;
    }
    if (!renamed) {
      safeUnlink(fsImpl, tmpPath);
    }
    throw err;
  }
}

function loadPersistedBoard(filePath, now = Date.now(), options) {
  const opts = options || {};
  const fsImpl = opts._fs || fs;
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new contract.ContractError('INVALID_PERSIST_PATH', 'persistence', '$', 'persist path must be a non-empty string');
  }
  const resolved = path.resolve(filePath);
  const st = fsImpl.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new contract.ContractError('INVALID_PERSIST_SOURCE', 'persistence', '$', 'persisted board must be a regular file');
  }
  const rawBytes = fsImpl.readFileSync(resolved);
  if (!Buffer.isBuffer(rawBytes)) {
    throw new contract.ContractError('INVALID_PERSIST_READ', 'persistence', '$', 'expected raw byte buffer');
  }
  const parsed = contract.parseBoardStrict(rawBytes, now, opts);
  contract.requireExactlyOneLead(parsed.agents, 'board.agents');
  if (opts.allowNonCanonicalBytes !== true) {
    const expectedText = contract.canonicalJson(parsed, 2) + '\n';
    const expectedBytes = Buffer.from(expectedText, 'utf8');
    if (Buffer.compare(rawBytes, expectedBytes) !== 0) {
      throw new contract.ContractError(
        'NON_CANONICAL_PERSISTED_BOARD',
        'persistence',
        '$',
        'persisted board bytes are not in canonical LF format',
      );
    }
  }
  return parsed;
}

function executeAndPersistOperation(filePath, board, command, options) {
  const opts = options || {};
  const prepared = contract.prepareOperation(board, command, opts);
  const strictOpts = {
    ...opts,
    requireVersion: opts.requireVersion !== false,
    requireCanonicalScope: opts.requireCanonicalScope !== false,
    requireRootHistory: opts.requireRootHistory !== false,
  };
  contract.validatePrepared(prepared, strictOpts);
  if (prepared.committed === true) {
    throw new contract.ContractError('STALE_BASE_REVISION', 'concurrency', 'board.revision', 'prepared operation was already committed');
  }
  const currentRevision = contract.getBoardRevision(board);
  if (currentRevision !== prepared.baseRevision) {
    throw new contract.ContractError(
      'STALE_BASE_REVISION',
      'concurrency',
      'board.revision',
      `stale base revision: expected ${prepared.baseRevision}, got ${currentRevision}`,
    );
  }
  const persistOpts = { ...strictOpts, now: prepared.nowMs };
  let persistMeta = null;
  if (prepared.noop) {
    serializeBoardCanonical(prepared.candidateBoard, prepared.nowMs, persistOpts);
  } else {
    persistMeta = persistBoardAtomic(filePath, prepared.candidateBoard, persistOpts);
  }
  const result = contract.commitPrepared(board, prepared);
  return {
    ok: true,
    noop: prepared.noop,
    result,
    revision: contract.getBoardRevision(board),
    persisted: persistMeta,
  };
}

module.exports = {
  MAX_PERSIST_BYTES,
  serializeBoardCanonical,
  persistBoardAtomic,
  loadPersistedBoard,
  executeAndPersistOperation,
};
