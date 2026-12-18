'use strict';

// Node test script for the Rust WASM core through core.js.
// Run: node test/run-tests.js (build the core first with
// node scripts/build-wasm.js, or just run npm test).
// Uses a real GVAS fixture (PropPack.sav from the trumank/uesave
// repository test data, MIT).

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const core = require('../core');

const extensionPath = path.join(__dirname, '..');
const fixturePath = path.join(__dirname, 'fixtures', 'PropPack.sav');
const fixture = fs.readFileSync(fixturePath);

let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log('PASS  ' + name + (detail ? '  (' + detail + ')' : ''));
  } else {
    failed++;
    console.log('FAIL  ' + name + (detail ? '  (' + detail + ')' : ''));
  }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sav-editor-test-'));
}

// Finds the first numeric leaf under root.properties and changes it.
function changeFirstNumber(jsonText, newValue) {
  const parsed = JSON.parse(jsonText);
  let changedPath = null;
  let oldValue = null;
  function walk(node, trail) {
    if (changedPath) return;
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, trail + '[' + i + ']'));
    } else if (node && typeof node === 'object') {
      for (const key of Object.keys(node)) walk(node[key], trail + '.' + key);
    } else if (typeof node === 'number') {
      changedPath = trail;
      oldValue = node;
    }
  }
  walk(parsed.root, 'root');
  if (!changedPath) throw new Error('No numeric leaf found in fixture JSON');
  // Apply the change by walking the same path again.
  const parts = changedPath.replace(/\[(\d+)\]/g, '.$1').split('.').slice(1);
  let node = parsed.root;
  for (let i = 0; i < parts.length - 1; i++) node = node[parts[i]];
  node[parts[parts.length - 1]] = newValue;
  return { text: JSON.stringify(parsed, null, 2) + '\n', changedPath, oldValue };
}

function readNumberAt(jsonText, changedPath) {
  const parsed = JSON.parse(jsonText);
  const parts = changedPath.replace(/\[(\d+)\]/g, '.$1').split('.').slice(1);
  let node = parsed.root;
  for (const part of parts) node = node[part];
  return node;
}

// Canonical JSON string with sorted keys, for semantic comparison.
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

console.log('wasm core: ' + path.join(extensionPath, 'wasm', 'sav_core.wasm'));
console.log('fixture: ' + fixturePath + ' (' + fixture.length + ' bytes)');
console.log('');

async function main() {
await core.initCore(extensionPath);

// 1. Detection by magic bytes.
check('detect GVAS', core.detectFormat(fixture).kind === 'gvas');
check('detect gzip-GVAS', core.detectFormat(zlib.gzipSync(fixture)).kind === 'gzip-gvas');
check('detect zlib-GVAS', core.detectFormat(zlib.deflateSync(fixture)).kind === 'zlib-gvas');
check('detect JSON', core.detectFormat(Buffer.from('{"a":1}')).kind === 'json');
check('detect INI', core.detectFormat(Buffer.from('[Video]\nBrightness=0.8\n')).kind === 'ini');
check('detect unknown', core.detectFormat(Buffer.from([0, 1, 2, 3, 255, 254, 0, 9])).kind === 'unknown');

// 2. GVAS decode, label, unmodified round-trip.
const decoded = core.decodeBuffer(fixture, {});
check('GVAS decode editable', decoded.editable === true);
check('GVAS label has engine version', /GVAS, UE4\+Release-4\.25/.test(decoded.label), decoded.label);
const reencoded = core.encodeText(decoded.text, decoded.format, {});
check('GVAS unmodified round-trip byte-identical', reencoded.equals(fixture), reencoded.length + ' bytes');
const decodedAgain = core.decodeBuffer(reencoded, {});
check(
  'GVAS unmodified round-trip semantically identical',
  canonical(JSON.parse(decoded.text)) === canonical(JSON.parse(decodedAgain.text))
);

// 3. GVAS edit plus safe save pipeline, backup created.
{
  const dir = tempDir();
  const file = path.join(dir, 'Settings.sav');
  fs.writeFileSync(file, fixture);
  const change = changeFirstNumber(decoded.text, 1234.5);
  const result = core.saveFileSafely(file, change.text, decoded.format, { backup: true });
  const after = core.decodeBuffer(fs.readFileSync(file), {});
  check(
    'GVAS edited value present after save',
    readNumberAt(after.text, change.changedPath) === 1234.5,
    change.changedPath + ': ' + change.oldValue + ' -> 1234.5'
  );
  check('GVAS backup equals original', fs.readFileSync(file + '.bak').equals(fixture));
  check('GVAS save reports bytes', result.bytes === fs.statSync(file).size, result.bytes + ' bytes');
  const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith('.sav-editor-tmp-'));
  check('GVAS no temp files left', leftovers.length === 0);
}

// 4. Gzip-wrapped GVAS: decode, edit, wrapper restored on save.
{
  const dir = tempDir();
  const file = path.join(dir, 'Wrapped.sav');
  const wrapped = zlib.gzipSync(fixture);
  fs.writeFileSync(file, wrapped);
  const dec = core.decodeBuffer(wrapped, {});
  check('gzip-GVAS label', /gzip wrapped/.test(dec.label), dec.label);
  const change = changeFirstNumber(dec.text, 777.25);
  core.saveFileSafely(file, change.text, dec.format, { backup: true });
  const saved = fs.readFileSync(file);
  check('gzip wrapper restored (magic bytes)', saved[0] === 0x1f && saved[1] === 0x8b);
  check('gzip inner is GVAS', core.isGvas(zlib.gunzipSync(saved)));
  const after = core.decodeBuffer(saved, {});
  check('gzip-GVAS edited value present', readNumberAt(after.text, change.changedPath) === 777.25);
}

// 5. Zlib-wrapped GVAS round-trip.
{
  const wrapped = zlib.deflateSync(fixture);
  const dec = core.decodeBuffer(wrapped, {});
  const enc = core.encodeText(dec.text, dec.format, {});
  check('zlib wrapper restored', core.detectFormat(enc).kind === 'zlib-gvas');
  check('zlib inner GVAS identical', zlib.inflateSync(enc).equals(fixture));
}

// 6. JSON .sav: pretty print, edit, save.
{
  const dir = tempDir();
  const file = path.join(dir, 'profile.sav');
  fs.writeFileSync(file, '{"brightness":0.5,"volume":80}');
  const dec = core.decodeBuffer(fs.readFileSync(file), {});
  check('JSON pretty printed', dec.text.includes('\n  "brightness": 0.5'));
  const edited = dec.text.replace('0.5', '0.9');
  core.saveFileSafely(file, edited, dec.format, { backup: true });
  check('JSON edited value saved', JSON.parse(fs.readFileSync(file, 'utf8')).brightness === 0.9);
  check('JSON backup created', fs.existsSync(file + '.bak'));
}

// 7. INI .sav: edit and save as text.
{
  const dir = tempDir();
  const file = path.join(dir, 'settings.sav');
  fs.writeFileSync(file, '[Video]\nBrightness=0.5\n');
  const dec = core.decodeBuffer(fs.readFileSync(file), {});
  check('INI detected and editable', dec.format.kind === 'ini' && dec.editable === true);
  core.saveFileSafely(file, dec.text.replace('0.5', '1.0'), dec.format, { backup: true });
  check('INI edited value saved', fs.readFileSync(file, 'utf8').includes('Brightness=1.0'));
}

// 8. Unknown binary: read-only view, strings extracted, save refused, file untouched.
{
  const dir = tempDir();
  const file = path.join(dir, 'mystery.sav');
  const blob = Buffer.concat([
    Buffer.from([0, 159, 146, 150, 0, 1, 2, 3]),
    Buffer.from('PlayerNameTestString', 'ascii'),
    Buffer.from([0, 0, 255, 10, 20, 30]),
  ]);
  fs.writeFileSync(file, blob);
  const dec = core.decodeBuffer(blob, {});
  check('unknown is read-only', dec.editable === false && dec.format.kind === 'unknown');
  check('unknown view contains extracted string', dec.text.includes('PlayerNameTestString'));
  check('unknown view contains hex dump', dec.text.includes('Hex dump preview'));
  let threw = false;
  try {
    core.saveFileSafely(file, dec.text, dec.format, { backup: true });
  } catch (_) {
    threw = true;
  }
  check('unknown save refused', threw);
  check('unknown file untouched', fs.readFileSync(file).equals(blob));
}

// 9. Invalid JSON edit on GVAS: save refused, original untouched, no temp left.
{
  const dir = tempDir();
  const file = path.join(dir, 'Settings.sav');
  fs.writeFileSync(file, fixture);
  let message = '';
  try {
    core.saveFileSafely(file, '{ this is not json', decoded.format, { backup: true });
  } catch (err) {
    message = err.message;
  }
  check('invalid JSON save refused with clear error', /Invalid JSON/.test(message), message);
  check('invalid JSON original untouched', fs.readFileSync(file).equals(fixture));
  check('invalid JSON no backup written', !fs.existsSync(file + '.bak'));
  const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith('.sav-editor-tmp-'));
  check('invalid JSON no temp files left', leftovers.length === 0);
}

// 10. Corrupt GVAS: clear decode error naming typeHints, not a crash.
{
  let message = '';
  try {
    core.decodeBuffer(Buffer.from('GVAS' + 'x'.repeat(64)), {});
  } catch (err) {
    message = err.message;
  }
  check('corrupt GVAS gives a clear error', /could not decode/.test(message), message.slice(0, 100));
}

// 11. Manifest regression checks. Without untrustedWorkspaces support the
// extension stays disabled in Restricted Mode and its custom editor never
// appears in the editor picker, which is how v0.1.0 shipped broken.
{
  const manifest = JSON.parse(
    fs.readFileSync(path.join(extensionPath, 'package.json'), 'utf8')
  );
  const capabilities = manifest.capabilities || {};
  check(
    'manifest supports untrusted workspaces',
    Boolean(capabilities.untrustedWorkspaces) &&
      capabilities.untrustedWorkspaces.supported === true
  );
  check(
    'manifest declares no virtual workspace support',
    Boolean(capabilities.virtualWorkspaces) &&
      capabilities.virtualWorkspaces.supported === false
  );
  // vsce package names the output <name>-<version>.vsix, and the README
  // install command must point at that exact file.
  const vsixName = manifest.name + '-' + manifest.version + '.vsix';
  const readme = fs.readFileSync(path.join(extensionPath, 'README.md'), 'utf8');
  check(
    'version matches VSIX name in README',
    /^\d+\.\d+\.\d+$/.test(manifest.version) && readme.includes(vsixName),
    vsixName
  );
  // Marketplace listings need an icon, and vsce fails packaging when the
  // manifest icon path does not exist.
  const iconPath = manifest.icon
    ? path.join(extensionPath, manifest.icon)
    : '';
  const selectors = (manifest.contributes.customEditors[0].selector || []).map(
    (entry) => entry.filenamePattern
  );
  check(
    'manifest opens .sav and .save files',
    selectors.includes('*.sav') && selectors.includes('*.save'),
    selectors.join(', ')
  );
  const menuWhens = manifest.contributes.menus['explorer/context'].map((entry) => entry.when);
  check(
    'explorer menu covers .save files',
    menuWhens.every((when) => when.includes('resourceExtname == .save')),
    menuWhens.join(' | ')
  );
  const typeHintsSetting =
    manifest.contributes.configuration.properties['savEditor.typeHints'];
  check(
    'manifest declares typeHints setting',
    Boolean(typeHintsSetting) &&
      typeHintsSetting.type === 'array' &&
      Array.isArray(typeHintsSetting.default) &&
      typeHintsSetting.default.length === 0 &&
      typeHintsSetting.description.includes('.EnemiesKilled.Key=Guid')
  );
  const changelogPath = path.join(extensionPath, 'CHANGELOG.md');
  check(
    'CHANGELOG exists with current version entry',
    fs.existsSync(changelogPath) &&
      fs.readFileSync(changelogPath, 'utf8').includes('[' + manifest.version + ']')
  );
  check(
    'manifest has no uesave binary commands or setting',
    !manifest.contributes.commands.some((c) => /uesave/i.test(c.command)) &&
      !('savEditor.uesavePath' in manifest.contributes.configuration.properties)
  );
  const wasmPath = path.join(extensionPath, 'wasm', 'sav_core.wasm');
  check(
    'wasm core built and present',
    fs.existsSync(wasmPath) && fs.statSync(wasmPath).size > 100000,
    fs.existsSync(wasmPath) ? fs.statSync(wasmPath).size + ' bytes' : 'missing'
  );
  check(
    'manifest icon file exists',
    Boolean(manifest.icon) &&
      fs.existsSync(iconPath) &&
      fs.statSync(iconPath).size > 0,
    manifest.icon || 'no icon field'
  );
}

// 12. Round-trip comparison tolerance, exercised through the core encode
// path: a JSON value that encodes and decodes back within float tolerance
// saves fine, and the Rust unit tests cover the first-difference paths.
{
  const oneUlp = 1 + Number.EPSILON;
  const text = JSON.stringify({ root: { properties: { Sensitivity_0: oneUlp } } });
  let ok = true;
  try {
    core.encodeText(text, { kind: 'json' }, {});
  } catch (_) {
    ok = false;
  }
  check('JSON round-trip through core encode passes', ok);
}

// 13. Type hints: validated in the Rust core, applied on decode.
{
  check(
    'valid typeHints accepted',
    JSON.stringify(
      core.validateTypeHints(['.EnemiesKilled.Key=Guid', '.UnlockedItemSkins.Skins=Guid'])
    ) ===
      JSON.stringify(['.EnemiesKilled.Key=Guid', '.UnlockedItemSkins.Skins=Guid'])
  );
  check(
    'empty typeHints accepted',
    JSON.stringify(core.validateTypeHints([])) === '[]' &&
      JSON.stringify(core.validateTypeHints(undefined)) === '[]'
  );
  for (const bad of [[''], ['   '], ['no-equals-sign'], ['.Path = Guid'], ['-t'], [42], 'not-an-array']) {
    let message = '';
    try {
      core.validateTypeHints(bad);
    } catch (err) {
      message = err.message;
    }
    check(
      'malformed typeHints rejected: ' + JSON.stringify(bad),
      /typeHints/.test(message),
      message
    );
  }
  const dec = core.decodeBuffer(fixture, {
    typeHints: ['.EnemiesKilled.Key=Guid'],
  });
  check('decode with typeHints succeeds', dec.editable === true, dec.label);
  let message = '';
  try {
    core.decodeBuffer(fixture, { typeHints: ['not a hint'] });
  } catch (err) {
    message = err.message;
  }
  check('decode rejects malformed typeHints', /typeHints/.test(message), message);
}

console.log('');
console.log('Result: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Test run crashed:', err);
  process.exit(1);
});
