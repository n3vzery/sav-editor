# sav-core

The format core of the SAV Editor extension, written in Rust and compiled
to WebAssembly (`wasm/sav_core.wasm` in the packaged extension).

Everything format-related lives here: detection by magic bytes (GVAS,
gzip/zlib wrapped GVAS, JSON, INI, XML, plain text, unknown binary),
GVAS decode and encode through the [uesave](https://github.com/trumank/uesave)
library (pinned to 0.7.1, the same version the extension used to bundle
as a binary), gzip and zlib wrap and unwrap, JSON validation and pretty
printing, type hint validation, decode warnings, and the round-trip
comparison with its float tolerance and first-difference error. The
JavaScript shell keeps only extension host duties: the custom editor
provider, the webview, file reads, the `.bak` copy, and the atomic
rename.

## Boundary choice

The ABI is hand-written instead of wasm-bindgen. The shell allocates
input buffers with `sav_alloc`, calls `sav_decode`, `sav_encode`,
`sav_detect`, or `sav_validate_hints`, and reads a result buffer laid out
as a little-endian u32 JSON header length, the JSON header, then an
optional binary payload (the encoded file bytes). Every failure returns
a structured `{ "ok": false, "error": "..." }` header that the shell
shows verbatim, so no panic crosses the boundary as an opaque trap for
expected error cases. This was chosen because the surface is four
functions and two buffer shapes: wasm-bindgen would add a code generation
tool that CI and every contributor must install and keep version-matched
with the crate, for glue the shell can write in about a hundred lines.
Plain `cargo build --target wasm32-unknown-unknown` is the whole build.

## Build

```sh
rustup target add wasm32-unknown-unknown
node scripts/build-wasm.js   # from the repository root
cargo test                   # unit tests, from this directory
```

The built `.wasm` is a build artifact and is not committed to git. CI
and `npm run package` always rebuild it from the current sources before
testing and packaging, so a stale core can never be packaged by
accident. `Cargo.lock` is committed and builds use `--locked`, so the
dependency set is pinned exactly.
