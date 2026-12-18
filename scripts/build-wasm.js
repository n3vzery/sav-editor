'use strict';

// Builds the Rust core to WebAssembly and copies it to wasm/sav_core.wasm.
// The .wasm file is a build artifact and is not committed to git: CI and
// `npm run package` always rebuild it from the current Rust sources, so a
// stale core can never be packaged by accident.
// Run: node scripts/build-wasm.js

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const rustDir = path.join(root, 'rust');
const outDir = path.join(root, 'wasm');
const built = path.join(
  rustDir,
  'target',
  'wasm32-unknown-unknown',
  'release',
  'sav_core.wasm'
);
const dest = path.join(outDir, 'sav_core.wasm');

function findCargo() {
  const candidates = [
    process.env.CARGO,
    'cargo',
    path.join(process.env.HOME || '', '.cargo', 'bin', 'cargo'),
    path.join(process.env.USERPROFILE || '', '.cargo', 'bin', 'cargo.exe'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0) return candidate;
  }
  return null;
}

function main() {
  const cargo = findCargo();
  if (!cargo) {
    console.error(
      'cargo not found. Install Rust from https://rustup.rs, then run:\n' +
        '  rustup target add wasm32-unknown-unknown\n' +
        '  node scripts/build-wasm.js'
    );
    process.exit(1);
  }

  const build = spawnSync(
    cargo,
    ['build', '--release', '--target', 'wasm32-unknown-unknown', '--locked'],
    { cwd: rustDir, stdio: 'inherit' }
  );
  if (build.error || build.status !== 0) {
    console.error(
      'cargo build failed. If the wasm target is missing, run:\n' +
        '  rustup target add wasm32-unknown-unknown'
    );
    process.exit(1);
  }
  if (!fs.existsSync(built)) {
    console.error('Build finished but ' + built + ' does not exist.');
    process.exit(1);
  }

  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(built, dest);
  const bytes = fs.readFileSync(dest);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  console.log(
    'wasm/sav_core.wasm: ' + bytes.length + ' bytes, sha256 ' + sha256
  );
}

main();
