'use strict';

// JavaScript shell around the Rust core compiled to WebAssembly
// (wasm/sav_core.wasm, sources in rust/). All format logic lives in Rust:
// detection, GVAS decode and encode through the uesave library, gzip and
// zlib wrappers, JSON validation, and the round-trip comparison. This
// module only loads the wasm, moves bytes across the boundary, and runs
// the file save pipeline (temp file, .bak copy, atomic rename).
// It must not import vscode, so it can be unit tested with plain Node.

const fs = require('fs');
const path = require('path');

let instance = null;
let initPromise = null;
let wasmPath = null;

// Loads and instantiates the wasm core once. Safe to call repeatedly and
// from several places at the same time.
function initCore(extensionPath) {
  if (instance) return Promise.resolve(instance);
  if (initPromise) return initPromise;
  wasmPath = path.join(extensionPath || __dirname, 'wasm', 'sav_core.wasm');
  initPromise = (async () => {
    let bytes;
    try {
      bytes = fs.readFileSync(wasmPath);
    } catch (err) {
      initPromise = null;
      throw new Error(
        'SAV Editor core (wasm/sav_core.wasm) is missing from the extension: ' +
          err.message
      );
    }
    const { instance: created } = await WebAssembly.instantiate(bytes, {});
    instance = created;
    return instance;
  })();
  return initPromise;
}

function requireInstance() {
  if (!instance) {
    throw new Error('SAV Editor core is not initialized yet. Call initCore first.');
  }
  return instance;
}

// Copies a Buffer into wasm memory. Returns [pointer, length].
function writeInput(exports, buffer) {
  if (buffer.length === 0) return [0, 0];
  const ptr = exports.sav_alloc(buffer.length);
  // Memory can grow during alloc, so read the buffer after allocating.
  new Uint8Array(exports.memory.buffer).set(buffer, ptr);
  return [ptr, buffer.length];
}

// Reads a result buffer: u32 header length, JSON header, binary payload.
// Frees the result buffer before returning.
function readResult(exports, ptr) {
  const view = new DataView(exports.memory.buffer);
  const headerLength = view.getUint32(ptr, true);
  const headerBytes = new Uint8Array(
    exports.memory.buffer,
    ptr + 4,
    headerLength
  );
  const header = JSON.parse(Buffer.from(headerBytes).toString('utf8'));
  // The payload length is declared in the header for encode results and
  // is zero for everything else.
  const payloadLength = header.bytes || 0;
  const payload = Buffer.from(
    new Uint8Array(exports.memory.buffer, ptr + 4 + headerLength, payloadLength)
  );
  exports.sav_dealloc(ptr, 4 + headerLength + payloadLength);
  return { header, payload };
}

function callCore(fn) {
  const exports = requireInstance().exports;
  try {
    return fn(exports);
  } catch (err) {
    if (!(err instanceof WebAssembly.RuntimeError)) throw err;
    // A trap means the core hit an internal failure. Drop the instance so
    // the next open re-instantiates a clean one, and surface a clear error
    // instead of a raw WebAssembly exception.
    instance = null;
    initPromise = null;
    throw new Error(
      'SAV Editor core failed internally (' +
        String(err && err.message ? err.message : err) +
        '). The file was not changed. Reopen it to retry.'
    );
  }
}

function checkOk(header) {
  if (!header.ok) {
    throw new Error(header.error || 'SAV Editor core reported an unknown error.');
  }
  return header;
}

function detectFormat(buffer) {
  const header = callCore((exports) => {
    const [ptr, len] = writeInput(exports, buffer);
    try {
      const { header } = readResult(exports, exports.sav_detect(ptr, len));
      return header;
    } finally {
      if (len > 0) exports.sav_dealloc(ptr, len);
    }
  });
  checkOk(header);
  return { kind: header.kind, wrapper: header.wrapper || null };
}

// Returns { format, label, text, editable, warnings }.
function decodeBuffer(buffer, options) {
  const opts = options || {};
  return callCore((exports) => {
    const [ptr, len] = writeInput(exports, buffer);
    const hints = Buffer.from(JSON.stringify(opts.typeHints || []), 'utf8');
    const [hintsPtr, hintsLen] = writeInput(exports, hints);
    try {
      const { header } = readResult(
        exports,
        exports.sav_decode(ptr, len, hintsPtr, hintsLen)
      );
      checkOk(header);
      return {
        format: {
          kind: header.format.kind,
          wrapper: header.format.wrapper || null,
        },
        label: header.label,
        text: header.text,
        editable: header.editable,
        warnings: header.warnings || '',
      };
    } finally {
      if (len > 0) exports.sav_dealloc(ptr, len);
      if (hintsLen > 0) exports.sav_dealloc(hintsPtr, hintsLen);
    }
  });
}

// Encodes edited text back to file bytes. The Rust core validates the
// JSON, encodes, decodes the result again, and compares it with the saved
// text (structure exact, numbers within a small float tolerance) before
// returning, so bytes that come back here are proven good.
// Throws with a clear message on failure.
function encodeText(text, format, options) {
  const opts = options || {};
  return callCore((exports) => {
    const request = Buffer.from(
      JSON.stringify({
        text,
        kind: format.kind,
        type_hints: opts.typeHints || [],
      }),
      'utf8'
    );
    const [ptr, len] = writeInput(exports, request);
    try {
      const { header, payload } = readResult(exports, exports.sav_encode(ptr, len));
      checkOk(header);
      return payload;
    } finally {
      if (len > 0) exports.sav_dealloc(ptr, len);
    }
  });
}

function validateTypeHints(typeHints) {
  return callCore((exports) => {
    const input = Buffer.from(JSON.stringify(typeHints || []), 'utf8');
    const [ptr, len] = writeInput(exports, input);
    try {
      const { header } = readResult(exports, exports.sav_validate_hints(ptr, len));
      checkOk(header);
      return header.hints;
    } finally {
      if (len > 0) exports.sav_dealloc(ptr, len);
    }
  });
}

function isGvas(buffer) {
  return buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'GVAS';
}

function isGvasKind(kind) {
  return kind === 'gvas' || kind === 'gzip-gvas' || kind === 'zlib-gvas';
}

function isJsonKind(kind) {
  return isGvasKind(kind) || kind === 'json';
}

// -------------------------------------------------------------- safe saving

// Save pipeline: encode and round-trip verify in the Rust core, write a
// temp file in the same directory, read it back and compare byte for byte
// with the verified encoding, back up the original to <file>.bak, then
// atomically replace it. On any failure the original file is left
// untouched.
function saveFileSafely(filePath, text, format, options) {
  const opts = options || {};
  const encoded = encodeText(text, format, opts);

  const dir = path.dirname(filePath);
  const tempPath = path.join(
    dir,
    '.sav-editor-tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 10)
  );
  let backupPath = null;
  try {
    fs.writeFileSync(tempPath, encoded);
    const reread = fs.readFileSync(tempPath);
    if (!reread.equals(encoded)) {
      throw new Error(
        'Round-trip check failed: the temporary file does not match the verified encoding. ' +
          'Original file left untouched.'
      );
    }

    if (opts.backup !== false && fs.existsSync(filePath)) {
      backupPath = filePath + '.bak';
      fs.copyFileSync(filePath, backupPath);
    }
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch (_) {
      // Cleanup is best effort, the original error matters more.
    }
    throw err;
  }
  return { backupPath, bytes: encoded.length };
}

module.exports = {
  initCore,
  detectFormat,
  decodeBuffer,
  encodeText,
  validateTypeHints,
  saveFileSafely,
  isGvas,
  isGvasKind,
  isJsonKind,
};
