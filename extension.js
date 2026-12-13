'use strict';

// SAV Editor: auto-decodes .sav files into editable JSON/text in VSCodium / VS Code.
// All format logic lives in core.js (no vscode import there, unit tested with Node).

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const core = require('./core');

const VIEW_TYPE = 'savEditor.sav';
const UESAVE_RELEASE_URL = 'https://github.com/trumank/uesave/releases/tag/v0.7.1';

function getSettings() {
  const config = vscode.workspace.getConfiguration('savEditor');
  return {
    uesavePathSetting: config.get('uesavePath', ''),
    backupOnSave: config.get('backupOnSave', true),
  };
}

function resolveUesave(context) {
  const { uesavePathSetting } = getSettings();
  return core.resolveUesavePath({
    settingPath: uesavePathSetting || null,
    extensionPath: context.extensionPath,
  });
}

class SavDocument {
  constructor(uri, decoded, error) {
    this.uri = uri;
    this.format = decoded ? decoded.format : { kind: 'unknown', wrapper: null };
    this.label = decoded ? decoded.label : 'Decode error';
    this.text = decoded ? decoded.text : '';
    this.savedText = this.text;
    this.editable = decoded ? decoded.editable : false;
    this.warnings = decoded ? decoded.warnings : '';
    this.error = error || null;
    this.webviews = new Set();
  }

  dispose() {
    this.webviews.clear();
  }

  post(message) {
    for (const panel of this.webviews) {
      panel.webview.postMessage(message);
    }
  }

  sendInit() {
    this.post({
      type: 'init',
      text: this.text,
      label: this.label,
      kind: this.format.kind,
      editable: this.editable,
      warnings: this.warnings,
      error: this.error,
    });
  }
}

class SavEditorProvider {
  constructor(context) {
    this.context = context;
    this._onDidChangeCustomDocument = new vscode.EventEmitter();
    this.onDidChangeCustomDocument = this._onDidChangeCustomDocument.event;
  }

  decodeFile(uri) {
    const buffer = fs.readFileSync(uri.fsPath);
    const uesavePath = resolveUesave(this.context);
    return core.decodeBuffer(buffer, { uesavePath });
  }

  async openCustomDocument(uri, openContext) {
    // Hot-exit backup: restore the unsaved text from the backup file.
    if (openContext && openContext.backupId) {
      try {
        const state = JSON.parse(fs.readFileSync(openContext.backupId, 'utf8'));
        let decoded = null;
        try {
          decoded = this.decodeFile(uri);
        } catch (_) {
          decoded = null;
        }
        const document = new SavDocument(uri, decoded, null);
        if (state.format) document.format = state.format;
        if (state.label) document.label = state.label;
        document.text = state.text;
        document.editable = state.editable !== false;
        return document;
      } catch (_) {
        // Broken backup: fall through to a normal open.
      }
    }

    try {
      const decoded = this.decodeFile(uri);
      return new SavDocument(uri, decoded, null);
    } catch (err) {
      // Never a blank screen: show the exact error plus how to fix it.
      return new SavDocument(uri, null, String(err && err.message ? err.message : err));
    }
  }

  async resolveCustomEditor(document, webviewPanel) {
    webviewPanel.webview.options = { enableScripts: true };
    document.webviews.add(webviewPanel);
    webviewPanel.onDidDispose(() => document.webviews.delete(webviewPanel));

    webviewPanel.webview.html = getWebviewHtml(webviewPanel.webview);

    webviewPanel.webview.onDidReceiveMessage(async (message) => {
      switch (message.type) {
        case 'ready':
          document.sendInit();
          break;
        case 'edit': {
          if (!document.editable || message.text === document.text) break;
          const previousText = document.text;
          const newText = message.text;
          document.text = newText;
          this._onDidChangeCustomDocument.fire({
            document,
            label: 'Edit save file',
            undo: async () => {
              document.text = previousText;
              document.post({ type: 'setText', text: previousText });
            },
            redo: async () => {
              document.text = newText;
              document.post({ type: 'setText', text: newText });
            },
          });
          break;
        }
        case 'revert':
          await vscode.commands.executeCommand('workbench.action.files.revert');
          break;
        case 'openHexEditor':
          await openWithHexEditor(document.uri);
          break;
        case 'downloadUesave':
          await vscode.env.openExternal(vscode.Uri.parse(UESAVE_RELEASE_URL));
          break;
        case 'locateUesave':
          await locateUesave();
          break;
      }
    });
  }

  async saveCustomDocument(document) {
    await this.saveTo(document, document.uri);
  }

  async saveCustomDocumentAs(document, destination) {
    await this.saveTo(document, destination);
  }

  async saveTo(document, destination) {
    if (document.error) {
      throw new Error('This file could not be decoded, saving is disabled: ' + document.error);
    }
    if (!document.editable) {
      throw new Error('Unknown binary format: saving is disabled for this file.');
    }
    const { backupOnSave } = getSettings();
    const uesavePath = resolveUesave(this.context);
    // Throws on any failure; the original file stays untouched in that case,
    // and VS Code shows the error and keeps the tab dirty.
    const result = core.saveFileSafely(destination.fsPath, document.text, document.format, {
      uesavePath,
      backup: backupOnSave,
    });
    document.savedText = document.text;
    document.post({
      type: 'saved',
      message:
        'Saved ' + result.bytes + ' bytes' + (result.backupPath ? ', backup: ' + path.basename(result.backupPath) : ''),
    });
  }

  async revertCustomDocument(document) {
    try {
      const decoded = this.decodeFile(document.uri);
      document.format = decoded.format;
      document.label = decoded.label;
      document.text = decoded.text;
      document.savedText = decoded.text;
      document.editable = decoded.editable;
      document.warnings = decoded.warnings;
      document.error = null;
    } catch (err) {
      document.error = String(err && err.message ? err.message : err);
      document.editable = false;
      document.text = '';
    }
    document.sendInit();
  }

  async backupCustomDocument(document, context) {
    const state = JSON.stringify({
      text: document.text,
      format: document.format,
      label: document.label,
      editable: document.editable,
    });
    fs.writeFileSync(context.destination.fsPath, state, 'utf8');
    return {
      id: context.destination.fsPath,
      delete: async () => {
        try {
          fs.unlinkSync(context.destination.fsPath);
        } catch (_) {
          // Already gone, nothing to do.
        }
      },
    };
  }
}

async function openWithHexEditor(uri) {
  const target = uri || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
  if (!target) {
    vscode.window.showWarningMessage('SAV Editor: no file selected.');
    return;
  }
  try {
    await vscode.commands.executeCommand('vscode.openWith', target, 'hexEditor.hexedit');
  } catch (_) {
    const choice = await vscode.window.showWarningMessage(
      'Hex Editor extension (ms-vscode.hexeditor) is not installed.',
      'Open Extensions'
    );
    if (choice === 'Open Extensions') {
      await vscode.commands.executeCommand('workbench.extensions.search', '@id:ms-vscode.hexeditor');
    }
  }
}

async function locateUesave() {
  const picked = await vscode.window.showOpenDialog({
    canSelectMany: false,
    openLabel: 'Use this uesave binary',
    filters: process.platform === 'win32' ? { Executable: ['exe'] } : {},
  });
  if (!picked || picked.length === 0) return;
  await vscode.workspace
    .getConfiguration('savEditor')
    .update('uesavePath', picked[0].fsPath, vscode.ConfigurationTarget.Global);
  vscode.window.showInformationMessage('SAV Editor: uesave path set to ' + picked[0].fsPath + '. Reopen the .sav file.');
}

function activate(context) {
  const provider = new SavEditorProvider(context);
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('savEditor.openAsJson', async (uri) => {
      const target = uri || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
      if (!target) {
        vscode.window.showWarningMessage('SAV Editor: no file selected.');
        return;
      }
      await vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('savEditor.openWithHexEditor', async (uri) => {
      await openWithHexEditor(uri);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('savEditor.downloadUesave', async () => {
      await vscode.env.openExternal(vscode.Uri.parse(UESAVE_RELEASE_URL));
      vscode.window.showInformationMessage(
        'Download the uesave build for your platform, extract it, then run "SAV Editor: Locate uesave binary". ' +
          'The bundled binary normally makes this unnecessary.'
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('savEditor.locateUesave', async () => {
      await locateUesave();
    })
  );
}

function deactivate() {}

function getNonce() {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}

function getWebviewHtml(webview) {
  const nonce = getNonce();
  const csp =
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "';";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>SAV Editor</title>
<style>
  html, body { height: 100%; margin: 0; padding: 0; }
  body {
    display: flex; flex-direction: column;
    background: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
  }
  #toolbar {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
    padding: 6px 10px;
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  #formatLabel { font-weight: 600; }
  #status { opacity: 0.85; }
  .spacer { flex: 1; }
  button {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    border: 1px solid var(--vscode-panel-border);
    border-radius: 3px; padding: 3px 10px; cursor: pointer;
    font-family: inherit; font-size: inherit;
  }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button:disabled { opacity: 0.45; cursor: default; }
  #errorBox {
    display: none; padding: 12px; white-space: pre-wrap;
    color: var(--vscode-errorForeground);
  }
  #errorBox button { margin-top: 10px; margin-right: 8px; }
  #warnings {
    display: none; padding: 6px 10px; white-space: pre-wrap; max-height: 90px; overflow: auto;
    border-bottom: 1px solid var(--vscode-panel-border);
    color: var(--vscode-editorWarning-foreground);
  }
  #editor {
    flex: 1; width: 100%; box-sizing: border-box; resize: none; border: none; outline: none;
    padding: 10px;
    background: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground);
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: var(--vscode-editor-font-size, 13px);
    line-height: 1.45;
    white-space: pre; overflow: auto;
  }
</style>
</head>
<body>
  <div id="toolbar">
    <span id="formatLabel">Loading...</span>
    <span id="status"></span>
    <span class="spacer"></span>
    <button id="formatBtn" type="button">Format JSON</button>
    <button id="validateBtn" type="button">Validate</button>
    <button id="revertBtn" type="button">Revert</button>
    <button id="hexBtn" type="button">Open in Hex Editor</button>
  </div>
  <div id="warnings"></div>
  <div id="errorBox"></div>
  <textarea id="editor" spellcheck="false" wrap="off" aria-label="Decoded save file content"></textarea>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const editor = document.getElementById('editor');
  const formatLabel = document.getElementById('formatLabel');
  const status = document.getElementById('status');
  const warningsBox = document.getElementById('warnings');
  const errorBox = document.getElementById('errorBox');
  const formatBtn = document.getElementById('formatBtn');
  const validateBtn = document.getElementById('validateBtn');
  const revertBtn = document.getElementById('revertBtn');
  const hexBtn = document.getElementById('hexBtn');
  let kind = 'unknown';
  let editable = false;
  let editTimer = null;

  function isJsonKind() {
    return kind === 'gvas' || kind === 'gzip-gvas' || kind === 'zlib-gvas' || kind === 'json';
  }

  function refreshButtons() {
    formatBtn.disabled = !editable || !isJsonKind();
    validateBtn.disabled = !isJsonKind();
    revertBtn.disabled = !editable;
  }

  function sendEdit() {
    vscode.postMessage({ type: 'edit', text: editor.value });
  }

  editor.addEventListener('input', () => {
    status.textContent = 'Edited, Ctrl+S to save back to .sav';
    if (editTimer) clearTimeout(editTimer);
    editTimer = setTimeout(sendEdit, 300);
  });
  editor.addEventListener('blur', () => {
    if (editTimer) { clearTimeout(editTimer); editTimer = null; }
    sendEdit();
  });
  editor.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      editor.setRangeText('  ', start, end, 'end');
      editor.dispatchEvent(new Event('input'));
    }
  });

  formatBtn.addEventListener('click', () => {
    try {
      editor.value = JSON.stringify(JSON.parse(editor.value), null, 2) + '\\n';
      status.textContent = 'Formatted';
      sendEdit();
    } catch (err) {
      status.textContent = 'Format failed: ' + err.message;
    }
  });

  validateBtn.addEventListener('click', () => {
    try {
      JSON.parse(editor.value);
      status.textContent = 'JSON is valid';
    } catch (err) {
      status.textContent = 'Invalid JSON: ' + err.message;
    }
  });

  revertBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'revert' });
  });

  hexBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'openHexEditor' });
  });

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (message.type === 'init') {
      kind = message.kind;
      editable = message.editable;
      formatLabel.textContent = message.label;
      editor.value = message.text || '';
      editor.readOnly = !editable;
      if (message.warnings) {
        warningsBox.style.display = 'block';
        warningsBox.textContent = 'uesave warnings (struct types guessed, check Map/Set values):\\n' + message.warnings;
      } else {
        warningsBox.style.display = 'none';
      }
      if (message.error) {
        errorBox.style.display = 'block';
        errorBox.textContent =
          'Could not decode this file:\\n\\n' + message.error +
          '\\n\\nIf uesave is missing, download it or point the extension at an existing binary. ' +
          'Then reopen the file.';
        const downloadBtn = document.createElement('button');
        downloadBtn.textContent = 'Download uesave (release page)';
        downloadBtn.addEventListener('click', () => vscode.postMessage({ type: 'downloadUesave' }));
        const locateBtn = document.createElement('button');
        locateBtn.textContent = 'Locate uesave binary';
        locateBtn.addEventListener('click', () => vscode.postMessage({ type: 'locateUesave' }));
        errorBox.appendChild(document.createElement('br'));
        errorBox.appendChild(downloadBtn);
        errorBox.appendChild(locateBtn);
        editor.style.display = 'none';
        status.textContent = 'Decode error, saving disabled';
      } else {
        errorBox.style.display = 'none';
        editor.style.display = 'block';
        status.textContent = editable
          ? 'Decoded automatically, Ctrl+S saves back to .sav'
          : 'Read-only fallback, saving disabled';
      }
      refreshButtons();
    } else if (message.type === 'setText') {
      editor.value = message.text;
    } else if (message.type === 'saved') {
      status.textContent = message.message;
    }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}

module.exports = { activate, deactivate };
