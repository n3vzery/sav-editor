'use strict';

// Smoke test for extension.js with a stubbed vscode module.
// Verifies activation, custom document open, edit events with undo,
// save back to binary with backup, unknown fallback, and the
// missing-uesave error document. It does not test real VSCodium UI.
// Run: node test/extension-smoke.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const core = require('../core');

const extensionPath = path.join(__dirname, '..');
const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'PropPack.sav'));
const uesavePath = core.resolveUesavePath({ extensionPath });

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

// Minimal vscode stub.
let capturedProvider = null;
const registeredCommands = [];
class EventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (listener) => {
      this.listeners.push(listener);
      return { dispose() {} };
    };
  }
  fire(value) {
    for (const listener of this.listeners) listener(value);
  }
}
const vscodeStub = {
  EventEmitter,
  ConfigurationTarget: { Global: 1 },
  Uri: {
    parse: (value) => ({ fsPath: value }),
    file: (value) => ({ fsPath: value }),
  },
  workspace: {
    getConfiguration: () => ({
      get: (key, fallback) => fallback,
      update: async () => {},
    }),
  },
  window: {
    registerCustomEditorProvider: (viewType, provider) => {
      capturedProvider = provider;
      return { dispose() {} };
    },
    showWarningMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    showOpenDialog: async () => undefined,
    activeTextEditor: undefined,
  },
  commands: {
    registerCommand: (id) => {
      registeredCommands.push(id);
      return { dispose() {} };
    },
    executeCommand: async () => undefined,
  },
  env: { openExternal: async () => true },
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return originalLoad.apply(this, arguments);
};
const extension = require('../extension');
Module._load = originalLoad;

function fakePanel() {
  const panel = {
    posted: [],
    messageHandler: null,
    webview: {
      options: null,
      html: '',
      postMessage: (message) => panel.posted.push(message),
      onDidReceiveMessage: (handler) => {
        panel.messageHandler = handler;
      },
    },
    onDidDispose: () => {},
  };
  return panel;
}

async function main() {
  const context = { extensionPath, subscriptions: [] };
  extension.activate(context);
  check('provider registered', capturedProvider !== null);
  check(
    'commands registered',
    ['savEditor.openAsJson', 'savEditor.openWithHexEditor', 'savEditor.downloadUesave', 'savEditor.locateUesave'].every(
      (id) => registeredCommands.includes(id)
    ),
    registeredCommands.join(', ')
  );
  const provider = capturedProvider;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sav-editor-smoke-'));
  const file = path.join(dir, 'Settings.sav');
  fs.writeFileSync(file, fixture);
  const uri = { fsPath: file };

  const document = await provider.openCustomDocument(uri, {});
  check('GVAS document decoded', document.editable === true && document.error === null, document.label);
  check('GVAS document text is JSON', (() => { JSON.parse(document.text); return true; })());

  const panel = fakePanel();
  await provider.resolveCustomEditor(document, panel);
  check('webview html set', panel.webview.html.includes('SAV Editor') && panel.webview.html.includes('Format JSON'));
  check(
    'webview has search, highlight layer, gutter and properties button',
    panel.webview.html.includes('id="searchInput"') &&
      panel.webview.html.includes('id="searchCount"') &&
      panel.webview.html.includes('id="highlightCode"') &&
      panel.webview.html.includes('id="gutter"') &&
      panel.webview.html.includes('id="propertiesBtn"')
  );
  check(
    'webview CSP intact with nonce script',
    panel.webview.html.includes('Content-Security-Policy') &&
      panel.webview.html.includes("default-src 'none'") &&
      /<script nonce="[A-Za-z0-9]{32}">/.test(panel.webview.html)
  );
  const monoStack =
    'Consolas, "Cascadia Mono", "Cascadia Code", "JetBrains Mono", "DejaVu Sans Mono", "Courier New", monospace';
  const cssBlock = (selector) => {
    const match = panel.webview.html.match(new RegExp('\\' + selector + ' \\{([^}]*)\\}'));
    return match ? match[1] : '';
  };
  check(
    'editor, highlight, highlight code and gutter use the explicit monospace stack',
    ['#editor', '#highlight', '#highlightCode', '#gutter'].every((selector) => {
      const block = cssBlock(selector);
      return (
        block.includes('font-family: ' + monoStack + ';') &&
        block.includes('font-size: 13px;') &&
        block.includes('line-height: 1.45;')
      );
    })
  );
  check(
    'no editor font declaration relies on the vscode editor font variables',
    !panel.webview.html.includes('var(--vscode-editor-font-family') &&
      !panel.webview.html.includes('var(--vscode-editor-font-size')
  );
  check(
    'webview escapes content before highlight innerHTML',
    panel.webview.html.includes('escapeHtml') &&
      panel.webview.html.includes('highlightJson')
  );
  await panel.messageHandler({ type: 'ready' });
  const init = panel.posted.find((m) => m.type === 'init');
  check('init message sent with label', !!init && /GVAS/.test(init.label), init && init.label);

  const changes = [];
  provider.onDidChangeCustomDocument((event) => changes.push(event));
  const parsed = JSON.parse(document.text);
  parsed.root.properties.PropList_0[0].PropPosition_7_B8CD81CD4E138D8E06FBBA8056FE4C85_0.Translation_0.x = 4242.5;
  const editedText = JSON.stringify(parsed, null, 2) + '\n';
  await panel.messageHandler({ type: 'edit', text: editedText });
  check('edit fires dirty change event', changes.length === 1 && document.text === editedText);

  await changes[0].undo();
  check('undo restores previous text', document.text !== editedText);
  await changes[0].redo();
  check('redo reapplies edit', document.text === editedText);

  await provider.saveCustomDocument(document);
  const after = core.decodeBuffer(fs.readFileSync(file), { uesavePath });
  const value = JSON.parse(after.text).root.properties.PropList_0[0]
    .PropPosition_7_B8CD81CD4E138D8E06FBBA8056FE4C85_0.Translation_0.x;
  check('save writes edited value to .sav', value === 4242.5, 'Translation x = ' + value);
  check('save created .bak of original', fs.readFileSync(file + '.bak').equals(fixture));
  check('saved status posted to webview', panel.posted.some((m) => m.type === 'saved'));

  // Backup (hot exit) round-trip.
  const backupPath = path.join(dir, 'backup.json');
  const backup = await provider.backupCustomDocument(document, { destination: { fsPath: backupPath } });
  const restored = await provider.openCustomDocument(uri, { backupId: backup.id });
  check('hot-exit backup restores text', restored.text === document.text);
  await backup.delete();
  check('backup delete works', !fs.existsSync(backupPath));

  // Unknown binary fallback.
  const unknownFile = path.join(dir, 'mystery.sav');
  fs.writeFileSync(unknownFile, Buffer.from([0, 1, 2, 0, 255, 65, 66, 67, 68, 69, 70, 0]));
  const unknownDoc = await provider.openCustomDocument({ fsPath: unknownFile }, {});
  check('unknown document read-only', unknownDoc.editable === false && unknownDoc.format.kind === 'unknown');
  let saveThrew = false;
  try {
    await provider.saveCustomDocument(unknownDoc);
  } catch (_) {
    saveThrew = true;
  }
  check('unknown document save throws', saveThrew);

  // Missing uesave: error document with instructions, not a blank screen.
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sav-editor-empty-'));
  extension.activate({ extensionPath: emptyDir, subscriptions: [] });
  const providerNoBinary = capturedProvider;
  const savedPath = process.env.PATH;
  process.env.PATH = '';
  try {
    const errorDoc = await providerNoBinary.openCustomDocument(uri, {});
    check(
      'missing uesave shows error document',
      errorDoc.editable === false && /uesave binary not found/.test(errorDoc.error || ''),
      (errorDoc.error || '').slice(0, 80)
    );
  } finally {
    process.env.PATH = savedPath;
  }

  console.log('');
  console.log('Result: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Smoke test crashed:', err);
  process.exit(1);
});
