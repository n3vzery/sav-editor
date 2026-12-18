# SAV Editor: Auto Decode

[![License](https://img.shields.io/github/license/n3vzery/sav-editor?style=flat)](LICENSE) [![CI](https://img.shields.io/github/actions/workflow/status/n3vzery/sav-editor/ci.yml?style=flat&label=CI)](https://github.com/n3vzery/sav-editor/actions/workflows/ci.yml)

An rscode, VSCodium and VS Code extension that opens `.sav` and `.save` game saves as readable JSON or text instead of hex. Click a save file, edit a value, press `Ctrl+S`, and the extension encodes it back to the original binary format. The format core is Rust compiled to WebAssembly, so there are no native binaries and it runs the same on every platform.

<!-- screenshot:hero | type=browser-ext | description=A decoded Unreal GVAS save open in VSCodium, JSON visible with the SAV Editor toolbar above it | priority=SHOULD | format=png -->

## Install

In VSCodium, search for **SAV Editor** in the Extensions view, or run:

```sh
codium --install-extension n3vzery.sav-editor
```

The extension is published on [Open VSX](https://open-vsx.org/extension/n3vzery/sav-editor), which is the registry VSCodium searches. It is not on the VS Code Marketplace yet, so VS Code users install the release file below.

Download `sav-editor-0.3.1.vsix` from the [latest release](https://github.com/n3vzery/sav-editor/releases), then run:

```sh
codium --install-extension sav-editor-0.3.1.vsix
```

VS Code takes the same file:

```sh
code --install-extension sav-editor-0.3.1.vsix
```

Upgrading an older install: add `--force` to either command. You can also install from the editor: Extensions view (`Ctrl+Shift+X`), `...` menu at the top of the view, "Install from VSIX...", pick the file.

It works in Restricted Mode, no need to trust the folder first.

## Supported editors and platforms

- rscode, VSCodium and VS Code 1.85 or newer (`engines.vscode` in `package.json`).
- Every platform the editor runs on: the core is one WebAssembly file, no per-platform binaries, nothing else to install.

## How to use

1. Click any `.sav` or `.save` file. It opens decoded, with the detected format in the toolbar, for example `GVAS, UE5+Release-5.5`.
2. Edit values. The tab shows the usual dirty dot while there are unsaved edits.
3. Press `Ctrl+S` to write the file back in its original format.

Decoded JSON is syntax highlighted with line numbers, in light and dark themes alike. `Ctrl+F` searches inside the decoded content, Enter and Shift+Enter jump between matches, and the Properties button jumps straight to the `root.properties` object where the actual save values live. Copy, cut and paste (`Ctrl+C`, `Ctrl+X`, `Ctrl+V`) work through the editor clipboard, so pasting a whole edited JSON back in is fine. The toolbar also has Format JSON, Validate, Revert, and Open in Hex Editor buttons. Raw bytes stay one step away: right-click the file, "Open With...", "Hex Editor" (that editor comes from the separate `ms-vscode.hexeditor` extension). "Open With..." then "SAV Editor: Auto Decode" brings the decoded view back.

Commands, from the Command Palette:

- `SAV Editor: Open as Decoded JSON/Text`
- `SAV Editor: Open in Hex Editor`

## Supported formats

Detection reads the file bytes, not the extension, in this order:

- GVAS: Unreal Engine saves (UE4 and UE5), decoded to JSON with the uesave 0.7.1 Rust library inside the WebAssembly core and encoded back on save.
- gzip or zlib wrapped GVAS: decompressed, decoded as GVAS, the same wrapper restored on save.
- JSON text: pretty-printed for editing, validated on save.
- INI, XML, and plain text: shown and saved as text.
- Unknown binary: read-only fallback with extracted printable strings and a hex dump preview. Saving is disabled, so the file cannot be damaged here.

## Save safety

Every save runs the same pipeline:

1. The edited JSON is validated before anything is written.
2. The new content is encoded in the Rust core, decoded again, and compared with what you saved, structure and strings exact, numbers within a small float tolerance. A mismatch aborts the save and the error names the first differing JSON path.
3. The verified bytes are written to a temporary file in the same folder and read back.
4. The current file is copied to `<file>.bak`.
5. The temporary file atomically replaces the original.

On any failure the original file stays untouched and the exact error is shown. Test on a copy of your save first anyway, it costs nothing.

## Settings

| Setting | Default | What it does |
|---------|---------|--------------|
| `savEditor.backupOnSave` | `true` | Copy the current file to `<file>.bak` before replacing it on save. |
| `savEditor.typeHints` | empty | Type hints passed to the GVAS decoder on decode, for Map and Set struct types the save file does not store. Each entry is one uesave type argument, for example `".EnemiesKilled.Key=Guid"`. Reopen the file after changing this. |

## Limitations

- Encrypted saves that need a game-specific key, and saves with game-specific checksums, are not supported. They fail to decode with the error shown, or fall back to the read-only unknown view.
- GVAS files do not store the struct type inside Map and Set properties. The decoder guesses the type and the editor shows a warning above the JSON. A wrong guess can fail decoding or misread values, so check Map and Set values before saving and keep the `.bak` backup. When the guess is wrong, set `savEditor.typeHints` with the real type, for example `".EnemiesKilled.Key=Guid"`, and reopen the file.
- No code folding or find-and-replace yet. Search finds and selects matches, replacing is manual. For heavy editing, copy the JSON into a normal editor tab and paste it back.
- Very large saves decode to very large JSON. Syntax highlighting switches off above a size threshold, with a note in the status line, and multi-megabyte text still gets slow to edit.

## Build from source

The format core is Rust in `rust/`, compiled to `wasm/sav_core.wasm`. The JavaScript shell (`extension.js` plus the loader in `core.js`) is only the custom editor provider, the webview UI, and the file save pipeline. You need Rust with the wasm target and Node:

```sh
git clone https://github.com/n3vzery/sav-editor.git
cd sav-editor
rustup target add wasm32-unknown-unknown
npm test
npm run package
```

`npm test` rebuilds the wasm core, runs the core tests against a real GVAS fixture, and runs a smoke test of `extension.js` with a stubbed `vscode` module. Rust unit tests run with `cargo test` in `rust/`. `npm run package` rebuilds the core and produces `sav-editor-0.3.1.vsix`. The built `.wasm` is not committed to git, it is always rebuilt from the current Rust sources before testing and packaging, so a stale core cannot ship by accident. See [rust/README.md](rust/README.md) for the core boundary design.

## Donations

If this project helped you, you can support its development:

- **Solana**: `E61oCnHN6LX6C8sperR9qwTnfV4LNVAikeUDgduo5fTz`
- **Ethereum**: `0xE842619E0AfF13F6440d6a2813a36273265fd7C8`
- **Bitcoin**: `bc1qajqs67eut9zjm2s07rpxkp0xqynchmhuu4vprs`
- **TON**: `UQBj3WVzC-SpWNS1vVeEk8HTo9m_ZpgQ0aVdHB5CQLRtjYLr`
- **USDT (TRC20)**: `TBDtLigEyPxVyRsbPvbS3Wpq33ZQ3ErrcQ`

## License

MIT, see [LICENSE](LICENSE). GVAS decoding and encoding uses the [uesave](https://github.com/trumank/uesave) Rust library by Truman Kilen, also MIT under its own license text, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
