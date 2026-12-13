'use strict';

// Downloads the bundled uesave binaries from the official GitHub release,
// verifies their sha256 against the release sha256.sum, and extracts them
// into bin/<platform>/. The binaries are not committed to git, this script
// is how a fresh clone (and CI) gets them.
//
// Usage: node scripts/fetch-uesave.js [--platform win32-x64|linux-x64|all]

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const VERSION = '0.7.1';
const BASE = 'https://github.com/trumank/uesave/releases/download/v' + VERSION + '/';
const TARGETS = {
  'win32-x64': { asset: 'uesave_cli-x86_64-pc-windows-msvc.zip', binary: 'uesave.exe' },
  'linux-x64': { asset: 'uesave_cli-x86_64-unknown-linux-gnu.tar.xz', binary: 'uesave' }
};

function download(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'sav-editor-fetch-uesave' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        download(res.headers.location).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('GET ' + url + ' failed with HTTP ' + res.statusCode));
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function extract(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  try {
    // GNU tar handles .tar.xz, bsdtar (Windows, macOS) also handles .zip.
    execFileSync('tar', ['-xf', archivePath, '-C', destDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    return;
  } catch (err) {
    if (process.platform === 'win32' && archivePath.endsWith('.zip')) {
      execFileSync('powershell', [
        '-NoProfile', '-Command',
        'Expand-Archive -Force -Path ' + JSON.stringify(archivePath) +
          ' -DestinationPath ' + JSON.stringify(destDir)
      ], { stdio: 'inherit' });
      return;
    }
    // Last resort for .zip on systems without bsdtar or unzip.
    execFileSync('python3', ['-m', 'zipfile', '-e', archivePath, destDir], { stdio: 'inherit' });
  }
}

function findFile(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFile(full, name);
      if (found) return found;
    } else if (entry.name === name) {
      return full;
    }
  }
  return null;
}

async function fetchPlatform(platform, checksums, root) {
  const target = TARGETS[platform];
  const expected = checksums[target.asset];
  if (!expected) throw new Error('No checksum for ' + target.asset + ' in sha256.sum');
  console.log('Downloading ' + target.asset + ' ...');
  const data = await download(BASE + target.asset);
  const actual = sha256(data);
  if (actual !== expected) {
    throw new Error('Checksum mismatch for ' + target.asset +
      ': expected ' + expected + ', got ' + actual);
  }
  console.log('Checksum OK: ' + actual);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-uesave-'));
  try {
    const archivePath = path.join(tmp, target.asset);
    fs.writeFileSync(archivePath, data);
    const extractDir = path.join(tmp, 'extracted');
    extract(archivePath, extractDir);
    const binary = findFile(extractDir, target.binary);
    if (!binary) throw new Error(target.binary + ' not found inside ' + target.asset);
    const destDir = path.join(root, 'bin', platform);
    fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, target.binary);
    fs.copyFileSync(binary, dest);
    if (platform !== 'win32-x64') fs.chmodSync(dest, 0o755);
    const license = findFile(extractDir, 'LICENSE');
    if (license) fs.copyFileSync(license, path.join(destDir, 'LICENSE-uesave.txt'));
    console.log('Installed ' + dest + ' (' + fs.statSync(dest).size + ' bytes)');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const argIndex = process.argv.indexOf('--platform');
  const requested = argIndex >= 0 ? process.argv[argIndex + 1] : 'all';
  const platforms = requested === 'all' ? Object.keys(TARGETS) : [requested];
  for (const platform of platforms) {
    if (!TARGETS[platform]) {
      throw new Error('Unknown platform "' + platform + '", use win32-x64, linux-x64 or all');
    }
  }
  const root = path.join(__dirname, '..');
  const sumsText = (await download(BASE + 'sha256.sum')).toString('utf8');
  const checksums = {};
  for (const line of sumsText.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/);
    if (match) checksums[match[2].trim()] = match[1];
  }
  for (const platform of platforms) {
    await fetchPlatform(platform, checksums, root);
  }
}

main().catch((err) => {
  console.error('fetch-uesave failed: ' + err.message);
  process.exit(1);
});
