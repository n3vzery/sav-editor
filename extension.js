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
    typeHints: config.get('typeHints', []),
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
    const { typeHints } = getSettings();
    return core.decodeBuffer(buffer, { uesavePath, typeHints });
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
    const { backupOnSave, typeHints } = getSettings();
    const uesavePath = resolveUesave(this.context);
    // Throws on any failure; the original file stays untouched in that case,
    // and VS Code shows the error and keeps the tab dirty.
    const result = core.saveFileSafely(destination.fsPath, document.text, document.format, {
      uesavePath,
      typeHints,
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
    --sav-key: #9cdcfe;
    --sav-string: #ce9178;
    --sav-number: #b5cea8;
    --sav-literal: #569cd6;
    --sav-punct: #d4d4d4;
  }
  body.vscode-light {
    --sav-key: #0451a5;
    --sav-string: #a31515;
    --sav-number: #098658;
    --sav-literal: #0000ff;
    --sav-punct: #383a42;
  }
  body.vscode-high-contrast {
    --sav-key: #9cdcfe;
    --sav-string: #f2c94c;
    --sav-number: #b5cea8;
    --sav-literal: #569cd6;
    --sav-punct: #ffffff;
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
  #searchBox { display: flex; align-items: center; gap: 6px; }
  #searchInput {
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 3px; padding: 3px 8px; width: 170px;
    font-family: inherit; font-size: inherit; outline: none;
  }
  #searchInput:focus { border-color: var(--vscode-focusBorder); }
  #searchCount { opacity: 0.85; min-width: 64px; }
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
  #editorWrap { flex: 1; display: flex; min-height: 0; }
  #gutter {
    overflow: hidden; flex: none; box-sizing: border-box;
    padding: 10px 8px 10px 10px; text-align: right; user-select: none;
    color: var(--vscode-editorLineNumber-foreground, #858585);
    border-right: 1px solid var(--vscode-panel-border);
    font-family: Consolas, "Cascadia Mono", "Cascadia Code", "JetBrains Mono", "DejaVu Sans Mono", "Courier New", monospace;
    font-size: 13px; font-weight: 400; letter-spacing: 0;
    line-height: 1.45; tab-size: 2; white-space: pre;
  }
  #editorStack { position: relative; flex: 1; min-width: 0; }
  #highlight {
    position: absolute; inset: 0; margin: 0; overflow: hidden; z-index: 0;
    pointer-events: none;
    font-family: Consolas, "Cascadia Mono", "Cascadia Code", "JetBrains Mono", "DejaVu Sans Mono", "Courier New", monospace;
    font-size: 13px; font-weight: 400; letter-spacing: 0;
    line-height: 1.45; tab-size: 2;
  }
  #highlightCode {
    display: block; padding: 10px; white-space: pre;
    font-family: Consolas, "Cascadia Mono", "Cascadia Code", "JetBrains Mono", "DejaVu Sans Mono", "Courier New", monospace;
    font-size: 13px; font-weight: 400; letter-spacing: 0; line-height: 1.45; tab-size: 2;
  }
  .tok-key { color: var(--sav-key); }
  .tok-string { color: var(--sav-string); }
  .tok-number { color: var(--sav-number); }
  .tok-literal { color: var(--sav-literal); }
  .tok-punct { color: var(--sav-punct); }
  #editor {
    position: absolute; inset: 0; width: 100%; height: 100%; z-index: 1;
    box-sizing: border-box; resize: none; border: none; outline: none;
    padding: 10px; margin: 0;
    background: transparent;
    color: var(--vscode-editor-foreground, #d4d4d4);
    caret-color: var(--vscode-editor-foreground, #d4d4d4);
    font-family: Consolas, "Cascadia Mono", "Cascadia Code", "JetBrains Mono", "DejaVu Sans Mono", "Courier New", monospace;
    font-size: 13px; font-weight: 400; letter-spacing: 0;
    line-height: 1.45; tab-size: 2;
    white-space: pre; overflow: auto;
  }
  #editor.highlighting { color: transparent; -webkit-text-fill-color: transparent; }
  #editor::selection { background: var(--vscode-editor-selectionBackground); }
</style>
</head>
<body>
  <div id="toolbar">
    <span id="formatLabel">Loading...</span>
    <span id="status"></span>
    <span class="spacer"></span>
    <span id="searchBox">
      <input id="searchInput" type="text" placeholder="Search (Ctrl+F)" aria-label="Search in decoded content">
      <span id="searchCount"></span>
    </span>
    <button id="propertiesBtn" type="button">Properties</button>
    <button id="formatBtn" type="button">Format JSON</button>
    <button id="validateBtn" type="button">Validate</button>
    <button id="revertBtn" type="button">Revert</button>
    <button id="hexBtn" type="button">Open in Hex Editor</button>
  </div>
  <div id="warnings"></div>
  <div id="errorBox"></div>
  <div id="editorWrap">
    <div id="gutter" aria-hidden="true">1</div>
    <div id="editorStack">
      <pre id="highlight" aria-hidden="true"><code id="highlightCode"></code></pre>
      <textarea id="editor" spellcheck="false" wrap="off" aria-label="Decoded save file content"></textarea>
    </div>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const editor = document.getElementById('editor');
  const editorWrap = document.getElementById('editorWrap');
  const gutter = document.getElementById('gutter');
  const highlight = document.getElementById('highlight');
  const highlightCode = document.getElementById('highlightCode');
  const formatLabel = document.getElementById('formatLabel');
  const status = document.getElementById('status');
  const warningsBox = document.getElementById('warnings');
  const errorBox = document.getElementById('errorBox');
  const searchInput = document.getElementById('searchInput');
  const searchCount = document.getElementById('searchCount');
  const propertiesBtn = document.getElementById('propertiesBtn');
  const formatBtn = document.getElementById('formatBtn');
  const validateBtn = document.getElementById('validateBtn');
  const revertBtn = document.getElementById('revertBtn');
  const hexBtn = document.getElementById('hexBtn');
  let kind = 'unknown';
  let editable = false;
  let hasError = false;
  let editTimer = null;
  let renderQueued = false;
  let highlightNote = '';
  let searchMatches = [];
  let searchIndex = -1;

  // Above this size the highlight layer is skipped, a multi-megabyte JSON
  // would otherwise re-tokenize on every keystroke and freeze the editor.
  const HIGHLIGHT_MAX_CHARS = 600000;
  const HIGHLIGHT_MAX_LINES = 30000;

  function isJsonKind() {
    return kind === 'gvas' || kind === 'gzip-gvas' || kind === 'zlib-gvas' || kind === 'json';
  }

  function refreshButtons() {
    formatBtn.disabled = !editable || !isJsonKind();
    validateBtn.disabled = !isJsonKind() || hasError;
    revertBtn.disabled = !editable;
    propertiesBtn.disabled = hasError;
  }

  function escapeHtml(text) {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function highlightGap(text) {
    return escapeHtml(text).replace(/([{}\\[\\],:])/g, '<span class="tok-punct">$1</span>');
  }

  // Small JSON tokenizer. Every piece of file content is escaped before it
  // reaches innerHTML, so save data cannot inject markup into the webview.
  function highlightJson(text) {
    const pattern = /("(?:\\\\.|[^"\\\\])*")(\\s*:)?|-?\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b|\\btrue\\b|\\bfalse\\b|\\bnull\\b/g;
    let html = '';
    let last = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      html += highlightGap(text.slice(last, match.index));
      const token = match[0];
      if (match[1] !== undefined) {
        const cls = match[2] !== undefined ? 'tok-key' : 'tok-string';
        html += '<span class="' + cls + '">' + escapeHtml(match[1]) + '</span>';
        if (match[2] !== undefined) html += highlightGap(match[2]);
      } else if (token === 'true' || token === 'false' || token === 'null') {
        html += '<span class="tok-literal">' + token + '</span>';
      } else {
        html += '<span class="tok-number">' + token + '</span>';
      }
      last = match.index + token.length;
    }
    html += highlightGap(text.slice(last));
    return html;
  }

  function syncScroll() {
    highlight.scrollTop = editor.scrollTop;
    highlight.scrollLeft = editor.scrollLeft;
    gutter.scrollTop = editor.scrollTop;
  }

  function render() {
    const text = editor.value;
    const lineCount = text === '' ? 1 : text.split('\\n').length;
    let numbers = '';
    for (let i = 1; i <= lineCount; i++) numbers += i + '\\n';
    gutter.textContent = numbers;
    const digits = String(lineCount).length;
    gutter.style.width = (digits * 9 + 26) + 'px';

    const tooLarge = text.length > HIGHLIGHT_MAX_CHARS || lineCount > HIGHLIGHT_MAX_LINES;
    if (isJsonKind() && !tooLarge) {
      // Trailing newline keeps the last line height in sync with the textarea.
      highlightCode.innerHTML = highlightJson(text) + '\\n';
      highlight.style.display = 'block';
      editor.classList.add('highlighting');
      highlightNote = '';
    } else {
      highlightCode.innerHTML = '';
      highlight.style.display = 'none';
      editor.classList.remove('highlighting');
      highlightNote = isJsonKind() && tooLarge
        ? ' Syntax highlighting is off for this large file.'
        : '';
    }
    syncScroll();
  }

  function queueRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }

  function lineHeightPx() {
    const style = getComputedStyle(editor);
    const parsed = parseFloat(style.lineHeight);
    if (parsed > 0) return parsed;
    return (parseFloat(style.fontSize) || 13) * 1.45;
  }

  function scrollToIndex(index) {
    const before = editor.value.slice(0, index);
    const line = before.split('\\n').length - 1;
    const column = index - (before.lastIndexOf('\\n') + 1);
    const fontSize = parseFloat(getComputedStyle(editor).fontSize) || 13;
    editor.scrollTop = Math.max(0, line * lineHeightPx() - editor.clientHeight / 3);
    editor.scrollLeft = Math.max(0, column * fontSize * 0.6 - editor.clientWidth / 3);
    syncScroll();
  }

  function selectRange(start, end, focusEditor) {
    if (focusEditor) editor.focus();
    editor.setSelectionRange(start, end);
    scrollToIndex(start);
  }

  function updateSearch() {
    const query = searchInput.value;
    searchMatches = [];
    searchIndex = -1;
    if (query === '') {
      searchCount.textContent = '';
      return;
    }
    const haystack = editor.value.toLowerCase();
    const needle = query.toLowerCase();
    let from = 0;
    while (searchMatches.length < 10000) {
      const found = haystack.indexOf(needle, from);
      if (found === -1) break;
      searchMatches.push(found);
      from = found + Math.max(1, needle.length);
    }
    searchCount.textContent = searchMatches.length === 0
      ? 'No matches'
      : searchMatches.length + (searchMatches.length === 1 ? ' match' : ' matches');
  }

  function jumpSearch(direction) {
    if (searchInput.value === '') return;
    if (searchMatches.length === 0) updateSearch();
    if (searchMatches.length === 0) return;
    if (searchIndex === -1) {
      const cursor = editor.selectionStart || 0;
      if (direction > 0) {
        searchIndex = searchMatches.findIndex((index) => index >= cursor);
        if (searchIndex === -1) searchIndex = 0;
      } else {
        searchIndex = searchMatches.length - 1;
        for (let i = searchMatches.length - 1; i >= 0; i--) {
          if (searchMatches[i] < cursor) { searchIndex = i; break; }
        }
      }
    } else {
      searchIndex = (searchIndex + direction + searchMatches.length) % searchMatches.length;
    }
    const start = searchMatches[searchIndex];
    selectRange(start, start + searchInput.value.length, false);
    searchCount.textContent = (searchIndex + 1) + ' of ' + searchMatches.length;
  }

  function sendEdit() {
    vscode.postMessage({ type: 'edit', text: editor.value });
  }

  editor.addEventListener('input', () => {
    status.textContent = 'Edited, Ctrl+S to save back to the file' + highlightNote;
    queueRender();
    if (searchInput.value !== '') updateSearch();
    if (editTimer) clearTimeout(editTimer);
    editTimer = setTimeout(sendEdit, 300);
  });
  editor.addEventListener('scroll', syncScroll);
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

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      searchInput.focus();
      searchInput.select();
    }
  });

  searchInput.addEventListener('input', updateSearch);
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      jumpSearch(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      editor.focus();
    }
  });

  propertiesBtn.addEventListener('click', () => {
    const text = editor.value;
    const rootIndex = text.indexOf('"root"');
    let index = rootIndex === -1 ? -1 : text.indexOf('"properties"', rootIndex);
    if (index === -1) index = text.indexOf('"properties"');
    if (index === -1) {
      status.textContent = 'No properties object found in this file.';
      return;
    }
    selectRange(index, index + '"properties"'.length, true);
    status.textContent = 'Jumped to properties.';
  });

  formatBtn.addEventListener('click', () => {
    try {
      editor.value = JSON.stringify(JSON.parse(editor.value), null, 2) + '\\n';
      render();
      status.textContent = 'Formatted' + highlightNote;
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
      hasError = Boolean(message.error);
      formatLabel.textContent = message.label;
      editor.value = message.text || '';
      editor.readOnly = !editable;
      if (message.warnings) {
        warningsBox.style.display = 'block';
        warningsBox.textContent = 'uesave warnings (struct types guessed, check Map/Set values, or set savEditor.typeHints):\\n' + message.warnings;
      } else {
        warningsBox.style.display = 'none';
      }
      if (message.error) {
        errorBox.style.display = 'block';
        errorBox.textContent =
          'Could not decode this file:\\n\\n' + message.error +
          '\\n\\nIf uesave is missing, download it or point the extension at an existing binary. ' +
          'If this is a Map/Set struct type guess failure, set savEditor.typeHints and reopen the file. ' +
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
        editorWrap.style.display = 'none';
        status.textContent = 'Decode error, saving disabled';
      } else {
        errorBox.style.display = 'none';
        editorWrap.style.display = 'flex';
        render();
        status.textContent = (editable
          ? 'Decoded automatically, Ctrl+S saves back to the file'
          : 'Read-only fallback, saving disabled') + highlightNote;
      }
      if (searchInput.value !== '') updateSearch();
      refreshButtons();
    } else if (message.type === 'setText') {
      editor.value = message.text;
      render();
      if (searchInput.value !== '') updateSearch();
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
