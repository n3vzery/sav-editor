'use strict';

// Core logic for the SAV Editor extension.
// This module must not import vscode, so it can be unit tested with plain Node.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const MAX_BUFFER = 512 * 1024 * 1024;

// ---------------------------------------------------------------- detection

function isGvas(buffer) {
  return buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'GVAS';
}

function tryGunzip(buffer) {
  try {
    return zlib.gunzipSync(buffer, { maxOutputLength: MAX_BUFFER });
  } catch (_) {
    return null;
  }
}

function tryInflate(buffer) {
  try {
    return zlib.inflateSync(buffer, { maxOutputLength: MAX_BUFFER });
  } catch (_) {
    return null;
  }
}

function isZlibHeader(buffer) {
  if (buffer.length < 2) return false;
  const cmf = buffer[0];
  const flg = buffer[1];
  // CMF low nibble 8 = deflate, and (CMF * 256 + FLG) must be a multiple of 31.
  return (cmf & 0x0f) === 8 && ((cmf << 8) + flg) % 31 === 0;
}

// Strict UTF-8 text check: no NUL bytes, almost everything printable.
function decodeText(buffer) {
  if (buffer.length === 0) return '';
  if (buffer.includes(0)) return null;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (_) {
    return null;
  }
  let printable = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code === 9 || code === 10 || code === 13 || code >= 32) printable++;
  }
  if (text.length > 0 && printable / text.length < 0.95) return null;
  return text;
}

function classifyText(text) {
  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch (_) {
      // A leading "[" can also be an INI section header, so only a leading
      // "{" is treated as broken JSON here. Both stay editable text.
      if (trimmed.startsWith('{')) return 'text';
    }
  }
  if (trimmed.startsWith('<?xml') || /^<[A-Za-z][^>]*>/.test(trimmed)) return 'xml';
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '' && !l.trim().startsWith(';') && !l.trim().startsWith('#'));
  const iniLike = lines.filter((l) => /^\[.*\]$/.test(l.trim()) || /^[^=\s][^=]*=/.test(l.trim())).length;
  if (lines.length > 0 && iniLike / lines.length >= 0.6) return 'ini';
  return 'text';
}

// Returns { kind, wrapper } where kind is one of:
// gvas, gzip-gvas, zlib-gvas, json, ini, xml, text, unknown.
function detectFormat(buffer) {
  if (isGvas(buffer)) return { kind: 'gvas', wrapper: null };
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    const inner = tryGunzip(buffer);
    if (inner && isGvas(inner)) return { kind: 'gzip-gvas', wrapper: 'gzip' };
  }
  if (isZlibHeader(buffer)) {
    const inner = tryInflate(buffer);
    if (inner && isGvas(inner)) return { kind: 'zlib-gvas', wrapper: 'zlib' };
  }
  const text = decodeText(buffer);
  if (text !== null) return { kind: classifyText(text), wrapper: null };
  return { kind: 'unknown', wrapper: null };
}

function unwrap(buffer, format) {
  if (format.wrapper === 'gzip') return zlib.gunzipSync(buffer, { maxOutputLength: MAX_BUFFER });
  if (format.wrapper === 'zlib') return zlib.inflateSync(buffer, { maxOutputLength: MAX_BUFFER });
  return buffer;
}

function wrap(buffer, format) {
  if (format.wrapper === 'gzip') return zlib.gzipSync(buffer);
  if (format.wrapper === 'zlib') return zlib.deflateSync(buffer);
  return buffer;
}

function isGvasKind(kind) {
  return kind === 'gvas' || kind === 'gzip-gvas' || kind === 'zlib-gvas';
}

function isJsonKind(kind) {
  return isGvasKind(kind) || kind === 'json';
}

// Best effort engine version string, for example "UE5+Release-5.5".
function engineVersionFromBytes(buffer) {
  const head = buffer.subarray(0, Math.min(buffer.length, 1024)).toString('latin1');
  const match = head.match(/\+*(UE[45]\+Release-[0-9]+(?:\.[0-9]+)*[A-Za-z]*)/);
  return match ? match[1] : null;
}

function engineVersionFromJson(text) {
  try {
    const parsed = JSON.parse(text);
    const version = parsed && parsed.header && parsed.header.engine_version;
    if (typeof version === 'string' && version !== '') {
      return version.replace(/^\++/, '');
    }
  } catch (_) {
    // Not JSON, ignore.
  }
  return null;
}

function formatLabel(format, buffer, decodedText) {
  switch (format.kind) {
    case 'gvas':
    case 'gzip-gvas':
    case 'zlib-gvas': {
      const version =
        (decodedText && engineVersionFromJson(decodedText)) ||
        (buffer && engineVersionFromBytes(unwrapQuiet(buffer, format)));
      const base = version ? 'GVAS, ' + version : 'GVAS';
      if (format.wrapper === 'gzip') return base + ' (gzip wrapped)';
      if (format.wrapper === 'zlib') return base + ' (zlib wrapped)';
      return base;
    }
    case 'json':
      return 'JSON text';
    case 'ini':
      return 'INI text';
    case 'xml':
      return 'XML text';
    case 'text':
      return 'Plain text';
    default:
      return 'Unknown binary';
  }
}

function unwrapQuiet(buffer, format) {
  try {
    return unwrap(buffer, format);
  } catch (_) {
    return buffer;
  }
}

// ------------------------------------------------------------ unknown view

function extractStrings(buffer, minLength, limit) {
  const min = minLength || 4;
  const max = limit || 200;
  const strings = [];
  let current = '';
  for (let i = 0; i < buffer.length && strings.length < max; i++) {
    const byte = buffer[i];
    if (byte >= 32 && byte < 127) {
      current += String.fromCharCode(byte);
    } else {
      if (current.length >= min) strings.push(current);
      current = '';
    }
  }
  if (current.length >= min && strings.length < max) strings.push(current);
  return strings;
}

function hexDump(buffer, maxBytes) {
  const limit = Math.min(buffer.length, maxBytes || 1024);
  const lines = [];
  for (let offset = 0; offset < limit; offset += 16) {
    const slice = buffer.subarray(offset, Math.min(offset + 16, limit));
    const hex = Array.from(slice, (b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(slice, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push(offset.toString(16).padStart(8, '0') + '  ' + hex.padEnd(47, ' ') + '  ' + ascii);
  }
  if (buffer.length > limit) {
    lines.push('... (' + (buffer.length - limit) + ' more bytes not shown)');
  }
  return lines.join('\n');
}

function unknownViewText(buffer) {
  const strings = extractStrings(buffer);
  const parts = [
    'This file is not a format the SAV Editor can decode.',
    'It is not GVAS (Unreal Engine save), not gzip/zlib wrapped GVAS, and not text.',
    'The view below is read-only and saving is disabled, so the file cannot be damaged here.',
    'Use "Open With" and pick Hex Editor to inspect the raw bytes.',
    '',
    'File size: ' + buffer.length + ' bytes',
    '',
    'Printable strings found (' + strings.length + ' shown):',
  ];
  for (const s of strings) parts.push('  ' + s);
  parts.push('', 'Hex dump preview:', '', hexDump(buffer));
  return parts.join('\n');
}

// ------------------------------------------------------------------ uesave

function runUesave(uesavePath, args, inputBuffer) {
  if (!uesavePath) {
    throw new Error(
      'uesave binary not found. Set savEditor.uesavePath, install uesave into PATH, ' +
        'or use the command "SAV Editor: Download uesave (open release page)".'
    );
  }
  const result = spawnSync(uesavePath, args, {
    input: inputBuffer,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  });
  if (result.error) {
    throw new Error('Failed to run uesave (' + uesavePath + '): ' + result.error.message);
  }
  const stderr = result.stderr ? result.stderr.toString('utf8').trim() : '';
  if (result.status !== 0) {
    throw new Error(
      'uesave ' + args[0] + ' failed with exit code ' + result.status + (stderr ? ':\n' + stderr : '')
    );
  }
  return { stdout: result.stdout, warnings: stderr };
}

// Type hints tell uesave the struct type inside Map and Set properties,
// where the save file itself carries no type context and guessing can fail.
// Each hint is one argument in uesave syntax, for example
// ".EnemiesKilled.Key=Guid". Hints are validated here and passed as
// separate argv entries, never through a shell, so a hint cannot smuggle
// extra flags or commands.
const TYPE_HINT_PATTERN = /^\.?[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*=[A-Za-z][A-Za-z0-9_]*$/;

function validateTypeHints(typeHints) {
  if (typeHints === undefined || typeHints === null) return [];
  if (!Array.isArray(typeHints)) {
    throw new Error('savEditor.typeHints must be an array of strings, for example [".EnemiesKilled.Key=Guid"].');
  }
  return typeHints.map((hint) => {
    if (typeof hint !== 'string' || hint.trim() === '') {
      throw new Error('savEditor.typeHints entries must be non-empty strings, for example ".EnemiesKilled.Key=Guid".');
    }
    const trimmed = hint.trim();
    if (!TYPE_HINT_PATTERN.test(trimmed)) {
      throw new Error(
        'Invalid savEditor.typeHints entry "' + hint + '". ' +
          'Expected uesave syntax like ".EnemiesKilled.Key=Guid": a dotted property path, ' +
          'an equals sign, and a type name, with no spaces.'
      );
    }
    return trimmed;
  });
}

function buildToJsonArgs(typeHints) {
  const args = ['to-json', '-i', '-', '-o', '-'];
  for (const hint of validateTypeHints(typeHints)) {
    args.push('-t', hint);
  }
  return args;
}

// Resolution order: user setting, bundled binary, then PATH.
function resolveUesavePath(options) {
  const opts = options || {};
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const exeName = platform === 'win32' ? 'uesave.exe' : 'uesave';

  if (opts.settingPath && fs.existsSync(opts.settingPath)) return opts.settingPath;

  if (opts.extensionPath) {
    const bundled = path.join(opts.extensionPath, 'bin', platform + '-' + arch, exeName);
    if (fs.existsSync(bundled)) return bundled;
  }

  const pathEnv = (opts.env && opts.env.PATH) || process.env.PATH || '';
  const separator = platform === 'win32' ? ';' : ':';
  for (const dir of pathEnv.split(separator)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// ------------------------------------------------------------ decode/encode

// Returns { format, label, text, editable, warnings }.
function decodeBuffer(buffer, options) {
  const opts = options || {};
  const format = detectFormat(buffer);

  if (isGvasKind(format.kind)) {
    const inner = unwrap(buffer, format);
    const { stdout, warnings } = runUesave(opts.uesavePath, buildToJsonArgs(opts.typeHints), inner);
    const text = stdout.toString('utf8');
    // Sanity: uesave output must be JSON, otherwise something is very wrong.
    JSON.parse(text);
    return {
      format,
      label: formatLabel(format, buffer, text),
      text,
      editable: true,
      warnings,
    };
  }

  if (format.kind === 'unknown') {
    return {
      format,
      label: formatLabel(format, buffer, null),
      text: unknownViewText(buffer),
      editable: false,
      warnings: '',
    };
  }

  const rawText = decodeText(buffer);
  let text = rawText;
  if (format.kind === 'json') {
    text = JSON.stringify(JSON.parse(rawText.replace(/^\uFEFF/, '')), null, 2) + '\n';
  }
  return {
    format,
    label: formatLabel(format, buffer, null),
    text,
    editable: true,
    warnings: '',
  };
}

// Encodes edited text back to file bytes. Throws with a clear message on failure.
function encodeText(text, format, options) {
  const opts = options || {};
  if (format.kind === 'unknown') {
    throw new Error('Unknown binary format: saving is disabled for this file.');
  }
  if (isGvasKind(format.kind)) {
    // Validate JSON first so the error points at the edit, not at uesave.
    try {
      JSON.parse(text);
    } catch (err) {
      throw new Error('Invalid JSON, file not saved: ' + err.message);
    }
    const { stdout } = runUesave(opts.uesavePath, ['from-json', '-i', '-', '-o', '-'], Buffer.from(text, 'utf8'));
    if (!isGvas(stdout)) {
      throw new Error('uesave from-json did not produce a GVAS file, file not saved.');
    }
    return wrap(stdout, format);
  }
  if (format.kind === 'json') {
    try {
      JSON.parse(text);
    } catch (err) {
      throw new Error('Invalid JSON, file not saved: ' + err.message);
    }
  }
  return Buffer.from(text, 'utf8');
}

// Canonical JSON string with sorted keys, for semantic comparison.
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

// Numbers compare with a small tolerance. uesave does not always re-parse
// a printed double to the exact same bits: a real CASE Settings.sav value
// 0.9932500123977661 came back as 0.993250012397766 after encode and
// decode, a 1 ULP shift (about 1e-16 relative). Strict string comparison
// rejected every save of that file. The tolerance below is far above that
// shift and far below float32 epsilon or any edit a user would make, so a
// real value change still fails the check.
const NUMBER_TOLERANCE = 1e-12;

function numbersClose(a, b) {
  if (a === b) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= NUMBER_TOLERANCE * Math.max(1, Math.abs(a), Math.abs(b));
}

// Structural comparison of two parsed JSON values. Strings, keys, array
// order, and structure must match exactly, numbers use numbersClose.
// Returns null when equal, otherwise the first difference found as
// { path, expected, actual } so the error message can name it.
function findFirstDifference(expected, actual, trail) {
  const here = trail || '(root)';
  const child = (key) => (trail ? trail + '.' + key : key);
  if (typeof expected === 'number' && typeof actual === 'number') {
    return numbersClose(expected, actual)
      ? null
      : { path: here, expected, actual };
  }
  if (
    expected === null ||
    actual === null ||
    typeof expected !== 'object' ||
    typeof actual !== 'object' ||
    Array.isArray(expected) !== Array.isArray(actual)
  ) {
    return expected === actual ? null : { path: here, expected, actual };
  }
  if (Array.isArray(expected)) {
    if (expected.length !== actual.length) {
      return {
        path: child('length'),
        expected: expected.length,
        actual: actual.length,
      };
    }
    for (let i = 0; i < expected.length; i++) {
      const diff = findFirstDifference(expected[i], actual[i], here + '[' + i + ']');
      if (diff) return diff;
    }
    return null;
  }
  const keys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) {
      return { path: child(key), expected: expected[key], actual: undefined };
    }
  }
  for (const key of actualKeys) {
    if (!Object.prototype.hasOwnProperty.call(expected, key)) {
      return { path: child(key), expected: undefined, actual: actual[key] };
    }
  }
  for (const key of keys) {
    const diff = findFirstDifference(expected[key], actual[key], child(key));
    if (diff) return diff;
  }
  return null;
}

function describeValue(value) {
  if (value === undefined) return '(missing)';
  const text = JSON.stringify(value);
  return text.length > 120 ? text.slice(0, 117) + '...' : text;
}

// Checks that encoded bytes decode back to the same content the user saved.
function verifyEncoded(encodedBuffer, savedText, format, options) {
  const decoded = decodeBuffer(encodedBuffer, options);
  if (isJsonKind(format.kind)) {
    const diff = findFirstDifference(
      JSON.parse(savedText),
      JSON.parse(decoded.text)
    );
    if (diff) {
      throw new Error(
        'Round-trip check failed: the encoded file does not decode back to the JSON you saved. ' +
          'First difference at ' +
          diff.path +
          ': saved ' +
          describeValue(diff.expected) +
          ', decoded back ' +
          describeValue(diff.actual) +
          '. Original file left untouched.'
      );
    }
  } else if (decoded.text !== savedText) {
    const savedLines = savedText.split('\n');
    const decodedLines = decoded.text.split('\n');
    let line = 0;
    while (
      line < Math.max(savedLines.length, decodedLines.length) &&
      savedLines[line] === decodedLines[line]
    ) {
      line++;
    }
    throw new Error(
      'Round-trip check failed: the encoded file does not decode back to the text you saved. ' +
        'First difference at line ' +
        (line + 1) +
        ': saved ' +
        describeValue(savedLines[line]) +
        ', decoded back ' +
        describeValue(decodedLines[line]) +
        '. Original file left untouched.'
    );
  }
  return true;
}

// -------------------------------------------------------------- safe saving

// Save pipeline: encode, write temp file in the same directory, re-decode and
// compare, back up the original to <file>.bak, then atomically replace it.
// On any failure the original file is left untouched.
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
    verifyEncoded(reread, text, format, opts);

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
  detectFormat,
  decodeBuffer,
  encodeText,
  verifyEncoded,
  findFirstDifference,
  saveFileSafely,
  resolveUesavePath,
  validateTypeHints,
  buildToJsonArgs,
  formatLabel,
  isGvas,
  isGvasKind,
  isJsonKind,
  extractStrings,
  hexDump,
  canonical,
};
