# SAV Editor: Auto Decode

Open `.sav` files in VSCodium or VS Code and see readable, editable content instead of hex. The format is detected automatically from the file bytes, not from the extension. Edit values, press `Ctrl+S`, and the file is encoded back to its original binary format.

Repository: https://github.com/n3vzery/sav-editor

## Install in VSCodium

Download `sav-editor-0.1.1.vsix` from the [latest release](https://github.com/n3vzery/sav-editor/releases), then from a terminal:

```
codium --install-extension sav-editor-0.1.1.vsix
```

Or in the editor: open the Extensions view (`Ctrl+Shift+X`), click the `...` menu at the top of the view, choose "Install from VSIX...", and pick `sav-editor-0.1.1.vsix`.

For VS Code the same works with `code --install-extension sav-editor-0.1.1.vsix`.

## How to use

1. Click any `.sav` file. It opens decoded: JSON for Unreal Engine saves, pretty-printed JSON for JSON saves, plain text for INI, XML, and text saves.
2. The toolbar shows the detected format, for example `GVAS, UE5+Release-5.5`. Buttons: Format JSON, Validate, Revert, Open in Hex Editor.
3. Edit values and press `Ctrl+S`. The tab shows the usual dirty dot while there are unsaved edits.

To look at raw bytes instead, right-click the file, choose "Open With...", and pick "Hex Editor" (requires the Hex Editor extension, `ms-vscode.hexeditor`, available on Open VSX). The toolbar button "Open in Hex Editor" does the same. To come back, right-click and choose "Open With..." then "SAV Editor: Auto Decode", or run the command "SAV Editor: Open as Decoded JSON/Text".

## Supported formats

Detection is by magic bytes and content, in this order:

- **GVAS**: Unreal Engine save files (UE4 and UE5), decoded to JSON with the bundled uesave tool and encoded back on save.
- **gzip or zlib wrapped GVAS**: decompressed, decoded as GVAS, and the same wrapper is restored on save.
- **JSON text**: pretty-printed for editing, validated on save.
- **INI, XML, and plain text**: shown and saved as text.
- **Unknown binary**: read-only fallback with extracted printable strings and a hex dump preview. Saving is disabled, so the file cannot be damaged here.

## Save safety

Every save goes through the same pipeline:

1. The edited JSON is validated before anything is written.
2. The new content is encoded to a temporary file in the same folder.
3. The temporary file is decoded again and compared with what you saved. If it does not match, the save is aborted.
4. The current file is copied to `<file>.bak` (can be turned off, see settings).
5. The temporary file atomically replaces the original.

On any failure the original file stays untouched and the exact error is shown.

## Settings

- `savEditor.uesavePath`: path to a uesave binary. Empty means: use the bundled binary for your platform, then search `PATH`.
- `savEditor.backupOnSave`: copy the current file to `<file>.bak` before replacing it. Default `true`.

Bundled uesave binaries: Windows x64 and Linux x64 (uesave 0.7.1). On other platforms, install uesave yourself and set `savEditor.uesavePath`, or run the command "SAV Editor: Locate uesave binary". The command "SAV Editor: Download uesave (open release page)" opens the official release page.

## Limitations

- Encrypted saves that need a game-specific key, and saves with game-specific checksums, are not supported. They will either fail to decode (the error is shown in the editor) or fall back to the read-only unknown view.
- GVAS files do not store the struct type inside Map and Set properties. uesave guesses the type and prints a warning, which the editor shows above the JSON. If the guess is wrong, decoding can fail or values can be misread. Check Map and Set values before saving, and keep the `.bak` backup.
- The editor is a plain text area with JSON formatting and validation, not a full code editor: no syntax highlighting, folding, or find-and-replace beyond the basics. For heavy editing, copy the JSON out, edit it in a normal editor tab, and paste it back.
- Very large saves decode to very large JSON. Editing stays usable, but expect the text area to be slow with multi-megabyte JSON.

## Development

Plain JavaScript, no build step. `core.js` holds all format logic and does not import `vscode`. `extension.js` is the custom editor provider and webview UI.

The bundled uesave binaries are not committed to git. Fetch them first (downloads uesave 0.7.1 for Windows x64 and Linux x64 from the official release, verifies sha256, extracts into `bin/`):

```
git clone https://github.com/n3vzery/sav-editor.git
cd sav-editor
node scripts/fetch-uesave.js --platform all
```

Run the tests (uses the Linux uesave binary and a real GVAS fixture):

```
node test/run-tests.js
node test/extension-smoke.js
```

The second script exercises `extension.js` against a stubbed `vscode` module: activation, document open, edit and undo events, save back to binary, hot-exit backup, and the error paths.

Package a VSIX:

```
npx @vscode/vsce package
```

## License

This extension is MIT licensed, see the `LICENSE` file. The bundled uesave tool is also MIT licensed, under its own separate license text, see Credits below.

## Credits

GVAS decoding and encoding uses [uesave](https://github.com/trumank/uesave) by Truman Kilen, MIT license. See `THIRD_PARTY_NOTICES.md` and the `LICENSE-uesave.txt` files next to the bundled binaries.
