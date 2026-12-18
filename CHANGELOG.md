# Change Log

All notable changes to the SAV Editor: Auto Decode extension are documented here.

## [0.2.1] - 2026-12-18

- Fixed the editor font falling back to a proportional UI font when the webview editor font variable was empty or invalid. The editor, syntax highlighting layer and line number gutter now use an explicit monospace stack (Consolas, Cascadia Mono, Cascadia Code, JetBrains Mono, DejaVu Sans Mono, Courier New, monospace) at 13px, identical on every layer so highlighting stays aligned with the text.

## [0.2.0] - 2026-12-18

- JSON syntax highlighting in the editor, with keys, strings, numbers, booleans and null in distinct colors that follow the light, dark and high contrast themes. Very large files fall back to plain text with a note in the status line instead of freezing.
- Line numbers gutter that scrolls with the content.
- In-editor search: `Ctrl+F` focuses the search box, Enter and Shift+Enter jump between matches, the match count is shown, Escape returns focus to the editor.
- Properties button in the toolbar jumps straight to the `root.properties` object of a decoded save.
- New `savEditor.typeHints` setting: type hints passed to uesave on decode, for Map and Set struct types the save file does not store. Example: `".EnemiesKilled.Key=Guid"`.
- `.save` files now open with the editor too, next to `.sav`.

## [0.1.2] - 2026-12-17

- Extension icon added, the JSON braces, shown in the marketplace listing and the Extensions view.
- Published to Open VSX, the registry VSCodium searches, so the extension installs from search instead of a downloaded file.
- Release automation: pushing a version tag runs the tests, packages the VSIX and publishes to Open VSX from GitHub Actions.

## [0.1.1] - 2026-12-13

- Fixed the editor missing from the editor picker in Restricted Mode: the manifest now declares untrusted workspace support, so `.sav` files open decoded without trusting the folder first.
- Fixed saving being rejected by the round-trip check when uesave re-parsed a printed double 1 ULP away from the saved value. Numbers now compare within a small float tolerance, structure and strings stay exact, and a real mismatch names the first differing JSON path in the error.

## [0.1.0] - 2026-12-13

- First release. Automatic format detection by file bytes: GVAS (Unreal Engine UE4 and UE5, decoded with the bundled uesave), gzip and zlib wrapped GVAS, JSON, INI, XML and plain text, with a read-only strings and hex fallback for unknown binary.
- Safe save pipeline: JSON validation, encode to a temporary file, decode again and compare, copy the original to `<file>.bak`, then atomically replace. On any failure the original file stays untouched.
- Format JSON, Validate, Revert and Open in Hex Editor toolbar buttons, uesave warnings shown above the JSON.
