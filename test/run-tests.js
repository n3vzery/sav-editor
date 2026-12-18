'use strict';

// Node test script for core.js. Run: node test/run-tests.js
// Uses the bundled linux-x64 uesave binary and a real GVAS fixture
// (PropPack.sav from the trumank/uesave repository test data, MIT).

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const core = require('../core');

const extensionPath = path.join(__dirname, '..');
const uesavePath = core.resolveUesavePath({ extensionPath });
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

console.log('uesave binary: ' + uesavePath);
console.log('fixture: ' + fixturePath + ' (' + fixture.length + ' bytes)');
console.log('');

// 1. Detection by magic bytes.
check('detect GVAS', core.detectFormat(fixture).kind === 'gvas');
check('detect gzip-GVAS', core.detectFormat(zlib.gzipSync(fixture)).kind === 'gzip-gvas');
check('detect zlib-GVAS', core.detectFormat(zlib.deflateSync(fixture)).kind === 'zlib-gvas');
check('detect JSON', core.detectFormat(Buffer.from('{"a":1}')).kind === 'json');
check('detect INI', core.detectFormat(Buffer.from('[Video]\nBrightness=0.8\n')).kind === 'ini');
check('detect unknown', core.detectFormat(Buffer.from([0, 1, 2, 3, 255, 254, 0, 9])).kind === 'unknown');

// 2. GVAS decode, label, unmodified round-trip.
const decoded = core.decodeBuffer(fixture, { uesavePath });
check('GVAS decode editable', decoded.editable === true);
check('GVAS label has engine version', /GVAS, UE4\+Release-4\.25/.test(decoded.label), decoded.label);
const reencoded = core.encodeText(decoded.text, decoded.format, { uesavePath });
check('GVAS unmodified round-trip byte-identical', reencoded.equals(fixture), reencoded.length + ' bytes');
const decodedAgain = core.decodeBuffer(reencoded, { uesavePath });
check(
  'GVAS unmodified round-trip semantically identical',
  core.canonical(JSON.parse(decoded.text)) === core.canonical(JSON.parse(decodedAgain.text))
);

// 3. GVAS edit plus safe save pipeline, backup created.
{
  const dir = tempDir();
  const file = path.join(dir, 'Settings.sav');
  fs.writeFileSync(file, fixture);
  const change = changeFirstNumber(decoded.text, 1234.5);
  const result = core.saveFileSafely(file, change.text, decoded.format, { uesavePath, backup: true });
  const after = core.decodeBuffer(fs.readFileSync(file), { uesavePath });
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
  const dec = core.decodeBuffer(wrapped, { uesavePath });
  check('gzip-GVAS label', /gzip wrapped/.test(dec.label), dec.label);
  const change = changeFirstNumber(dec.text, 777.25);
  core.saveFileSafely(file, change.text, dec.format, { uesavePath, backup: true });
  const saved = fs.readFileSync(file);
  check('gzip wrapper restored (magic bytes)', saved[0] === 0x1f && saved[1] === 0x8b);
  check('gzip inner is GVAS', core.isGvas(zlib.gunzipSync(saved)));
  const after = core.decodeBuffer(saved, { uesavePath });
  check('gzip-GVAS edited value present', readNumberAt(after.text, change.changedPath) === 777.25);
}

// 5. Zlib-wrapped GVAS round-trip.
{
  const wrapped = zlib.deflateSync(fixture);
  const dec = core.decodeBuffer(wrapped, { uesavePath });
  const enc = core.encodeText(dec.text, dec.format, { uesavePath });
  check('zlib wrapper restored', core.detectFormat(enc).kind === 'zlib-gvas');
  check('zlib inner GVAS identical', zlib.inflateSync(enc).equals(fixture));
}

// 6. JSON .sav: pretty print, edit, save.
{
  const dir = tempDir();
  const file = path.join(dir, 'profile.sav');
  fs.writeFileSync(file, '{"brightness":0.5,"volume":80}');
  const dec = core.decodeBuffer(fs.readFileSync(file), { uesavePath });
  check('JSON pretty printed', dec.text.includes('\n  "brightness": 0.5'));
  const edited = dec.text.replace('0.5', '0.9');
  core.saveFileSafely(file, edited, dec.format, { uesavePath, backup: true });
  check('JSON edited value saved', JSON.parse(fs.readFileSync(file, 'utf8')).brightness === 0.9);
  check('JSON backup created', fs.existsSync(file + '.bak'));
}

// 7. INI .sav: edit and save as text.
{
  const dir = tempDir();
  const file = path.join(dir, 'settings.sav');
  fs.writeFileSync(file, '[Video]\nBrightness=0.5\n');
  const dec = core.decodeBuffer(fs.readFileSync(file), { uesavePath });
  check('INI detected and editable', dec.format.kind === 'ini' && dec.editable === true);
  core.saveFileSafely(file, dec.text.replace('0.5', '1.0'), dec.format, { uesavePath, backup: true });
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
  const dec = core.decodeBuffer(blob, { uesavePath });
  check('unknown is read-only', dec.editable === false && dec.format.kind === 'unknown');
  check('unknown view contains extracted string', dec.text.includes('PlayerNameTestString'));
  check('unknown view contains hex dump', dec.text.includes('Hex dump preview'));
  let threw = false;
  try {
    core.saveFileSafely(file, dec.text, dec.format, { uesavePath, backup: true });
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
    core.saveFileSafely(file, '{ this is not json', decoded.format, { uesavePath, backup: true });
  } catch (err) {
    message = err.message;
  }
  check('invalid JSON save refused with clear error', /Invalid JSON/.test(message), message);
  check('invalid JSON original untouched', fs.readFileSync(file).equals(fixture));
  check('invalid JSON no backup written', !fs.existsSync(file + '.bak'));
  const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith('.sav-editor-tmp-'));
  check('invalid JSON no temp files left', leftovers.length === 0);
}

// 10. Missing uesave binary: clear error, not a crash.
{
  let message = '';
  try {
    core.decodeBuffer(fixture, { uesavePath: null });
  } catch (err) {
    message = err.message;
  }
  check('missing uesave gives instructions', /uesave binary not found/.test(message));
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
    'manifest icon file exists',
    Boolean(manifest.icon) &&
      fs.existsSync(iconPath) &&
      fs.statSync(iconPath).size > 0,
    manifest.icon || 'no icon field'
  );
}

// 12. Round-trip comparison tolerance. uesave can re-parse a printed
// double to a value 1 ULP away, which must not fail a save, while a real
// change still fails and the error names the first differing path.
{
  const oneUlp = 1 + Number.EPSILON;
  check(
    'one ULP float shift compares equal',
    core.findFirstDifference(
      { root: { properties: { Sensitivity_0: oneUlp } } },
      { root: { properties: { Sensitivity_0: 1 } } }
    ) === null
  );
  check(
    'float diff inside tolerance compares equal',
    core.findFirstDifference({ value: 100 }, { value: 100 + 5e-11 }) === null
  );
  const outside = core.findFirstDifference({ value: 100 }, { value: 100 + 5e-9 });
  check(
    'float diff outside tolerance is reported',
    outside !== null && outside.path === 'value',
    outside ? outside.path : 'no diff'
  );
  check(
    'string mismatch is exact, no tolerance',
    core.findFirstDifference({ name: 'abc' }, { name: 'abd' }).path === 'name'
  );
  check(
    'missing key is reported with its path',
    core.findFirstDifference({ a: { b: 1 } }, { a: {} }).path === 'a.b'
  );
  let message = '';
  try {
    core.verifyEncoded(
      Buffer.from('{"root":{"properties":{"Brightness_0":2}}}'),
      '{"root":{"properties":{"Brightness_0":1}}}',
      { kind: 'json' },
      {}
    );
  } catch (err) {
    message = err.message;
  }
  check(
    'round-trip error names first differing path and values',
    message.includes('root.properties.Brightness_0') &&
      message.includes('saved 1') &&
      message.includes('decoded back 2'),
    message
  );
}

// 13. Type hints: validated, passed to uesave as repeated -t arguments,
// never through a shell. A fake uesave records its argv to prove it.
{
  check(
    'typeHints args built as repeated -t',
    JSON.stringify(
      core.buildToJsonArgs(['.EnemiesKilled.Key=Guid', '.UnlockedItemSkins.Skins=Guid'])
    ) ===
      JSON.stringify([
        'to-json', '-i', '-', '-o', '-',
        '-t', '.EnemiesKilled.Key=Guid',
        '-t', '.UnlockedItemSkins.Skins=Guid',
      ])
  );
  check(
    'empty typeHints add no arguments',
    JSON.stringify(core.buildToJsonArgs([])) ===
      JSON.stringify(['to-json', '-i', '-', '-o', '-']) &&
      JSON.stringify(core.buildToJsonArgs(undefined)) ===
        JSON.stringify(['to-json', '-i', '-', '-o', '-'])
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

  const dir = tempDir();
  const argvFile = path.join(dir, 'argv.json');
  const fakeUesave = path.join(dir, 'fake-uesave');
  fs.writeFileSync(
    fakeUesave,
    '#!/usr/bin/env node\n' +
      'require("fs").writeFileSync(process.env.SAV_TEST_ARGV, JSON.stringify(process.argv.slice(2)));\n' +
      'process.stdout.write(JSON.stringify({ root: { properties: {} } }));\n'
  );
  fs.chmodSync(fakeUesave, 0o755);
  process.env.SAV_TEST_ARGV = argvFile;
  try {
    const dec = core.decodeBuffer(fixture, {
      uesavePath: fakeUesave,
      typeHints: ['.EnemiesKilled.Key=Guid'],
    });
    const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
    check(
      'decode passes typeHints to uesave argv',
      dec.editable === true &&
        argv.includes('-t') &&
        argv[argv.indexOf('-t') + 1] === '.EnemiesKilled.Key=Guid',
      argv.join(' ')
    );
  } finally {
    delete process.env.SAV_TEST_ARGV;
  }
}

console.log('');
console.log('Result: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed === 0 ? 0 : 1);
