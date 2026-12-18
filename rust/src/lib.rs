//! Format core for the SAV Editor extension.
//!
//! All format logic lives here and is compiled to WebAssembly: detection by
//! magic bytes, GVAS decode and encode through the uesave library, gzip and
//! zlib wrappers, JSON validation, and the round-trip comparison. The
//! JavaScript shell only does extension host work: the custom editor
//! provider, the webview, file reads, the .bak copy, and the atomic rename.
//!
//! Boundary: a small hand-written ABI instead of wasm-bindgen. The shell
//! allocates input buffers with `sav_alloc`, calls one of the `sav_*`
//! functions, and reads a result buffer laid out as a little-endian u32 JSON
//! header length, the JSON header, then an optional binary payload. Every
//! failure is a structured `{ "ok": false, "error": "..." }` header, never a
//! panic across the boundary. This keeps the build reproducible with plain
//! cargo and no extra code generation tool in CI.

use std::io::{Cursor, Read, Write};

use flate2::read::{GzDecoder, ZlibDecoder};
use flate2::write::{GzEncoder, ZlibEncoder};
use flate2::Compression;
use serde::Serialize;
use serde_json::{json, Value};

const MAX_BUFFER: u64 = 512 * 1024 * 1024;
const NUMBER_TOLERANCE: f64 = 1e-12;

// ------------------------------------------------------------------ formats

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Gvas,
    GzipGvas,
    ZlibGvas,
    Json,
    Ini,
    Xml,
    Text,
    Unknown,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Gvas => "gvas",
            Kind::GzipGvas => "gzip-gvas",
            Kind::ZlibGvas => "zlib-gvas",
            Kind::Json => "json",
            Kind::Ini => "ini",
            Kind::Xml => "xml",
            Kind::Text => "text",
            Kind::Unknown => "unknown",
        }
    }

    fn from_str(s: &str) -> Option<Kind> {
        Some(match s {
            "gvas" => Kind::Gvas,
            "gzip-gvas" => Kind::GzipGvas,
            "zlib-gvas" => Kind::ZlibGvas,
            "json" => Kind::Json,
            "ini" => Kind::Ini,
            "xml" => Kind::Xml,
            "text" => Kind::Text,
            "unknown" => Kind::Unknown,
            _ => return None,
        })
    }

    fn wrapper(self) -> Option<&'static str> {
        match self {
            Kind::GzipGvas => Some("gzip"),
            Kind::ZlibGvas => Some("zlib"),
            _ => None,
        }
    }

    fn is_gvas(self) -> bool {
        matches!(self, Kind::Gvas | Kind::GzipGvas | Kind::ZlibGvas)
    }

    fn is_json(self) -> bool {
        self.is_gvas() || self == Kind::Json
    }
}

fn is_gvas(buffer: &[u8]) -> bool {
    buffer.len() >= 4 && &buffer[..4] == b"GVAS"
}

fn try_gunzip(buffer: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    GzDecoder::new(buffer)
        .take(MAX_BUFFER + 1)
        .read_to_end(&mut out)
        .ok()?;
    if out.len() as u64 > MAX_BUFFER {
        return None;
    }
    Some(out)
}

fn try_inflate(buffer: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    ZlibDecoder::new(buffer)
        .take(MAX_BUFFER + 1)
        .read_to_end(&mut out)
        .ok()?;
    if out.len() as u64 > MAX_BUFFER {
        return None;
    }
    Some(out)
}

fn is_zlib_header(buffer: &[u8]) -> bool {
    if buffer.len() < 2 {
        return false;
    }
    let cmf = buffer[0] as u32;
    let flg = buffer[1] as u32;
    // CMF low nibble 8 = deflate, and (CMF * 256 + FLG) must be a multiple of 31.
    (cmf & 0x0f) == 8 && ((cmf << 8) + flg).is_multiple_of(31)
}

// Strict UTF-8 text check: no NUL bytes, almost everything printable.
fn decode_text(buffer: &[u8]) -> Option<String> {
    if buffer.is_empty() {
        return Some(String::new());
    }
    if buffer.contains(&0) {
        return None;
    }
    let text = std::str::from_utf8(buffer).ok()?;
    let total = text.chars().count();
    let printable = text
        .chars()
        .filter(|ch| {
            let code = *ch as u32;
            code == 9 || code == 10 || code == 13 || code >= 32
        })
        .count();
    if total > 0 && (printable as f64) / (total as f64) < 0.95 {
        return None;
    }
    Some(text.to_string())
}

fn classify_text(text: &str) -> Kind {
    let trimmed = text.strip_prefix('\u{feff}').unwrap_or(text).trim_start();
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        if serde_json::from_str::<Value>(trimmed).is_ok() {
            return Kind::Json;
        }
        // A leading "[" can also be an INI section header, so only a leading
        // "{" is treated as broken JSON here. Both stay editable text.
        if trimmed.starts_with('{') {
            return Kind::Text;
        }
    }
    if trimmed.starts_with("<?xml") || is_xml_tag_start(trimmed) {
        return Kind::Xml;
    }
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .filter(|l| {
            let t = l.trim();
            !t.is_empty() && !t.starts_with(';') && !t.starts_with('#')
        })
        .collect();
    let ini_like = lines
        .iter()
        .filter(|l| {
            let t = l.trim();
            (t.starts_with('[') && t.ends_with(']') && t.len() >= 2) || is_ini_assignment(t)
        })
        .count();
    if !lines.is_empty() && (ini_like as f64) / (lines.len() as f64) >= 0.6 {
        return Kind::Ini;
    }
    Kind::Text
}

fn is_xml_tag_start(text: &str) -> bool {
    // Equivalent of the old JS regex /^<[A-Za-z][^>]*>/.
    let bytes = text.as_bytes();
    if bytes.len() < 3 || bytes[0] != b'<' || !bytes[1].is_ascii_alphabetic() {
        return false;
    }
    text[2..].contains('>')
}

fn is_ini_assignment(line: &str) -> bool {
    // Equivalent of the old JS regex /^[^=\s][^=]*=/.
    let mut chars = line.chars();
    match chars.next() {
        Some(first) if first != '=' && !first.is_whitespace() => {}
        _ => return false,
    }
    line.contains('=')
}

fn detect_format(buffer: &[u8]) -> Kind {
    if is_gvas(buffer) {
        return Kind::Gvas;
    }
    if buffer.len() >= 2 && buffer[0] == 0x1f && buffer[1] == 0x8b {
        if let Some(inner) = try_gunzip(buffer) {
            if is_gvas(&inner) {
                return Kind::GzipGvas;
            }
        }
    }
    if is_zlib_header(buffer) {
        if let Some(inner) = try_inflate(buffer) {
            if is_gvas(&inner) {
                return Kind::ZlibGvas;
            }
        }
    }
    if let Some(text) = decode_text(buffer) {
        return classify_text(&text);
    }
    Kind::Unknown
}

fn unwrap(buffer: &[u8], kind: Kind) -> Result<Vec<u8>, String> {
    match kind {
        Kind::GzipGvas => try_gunzip(buffer).ok_or_else(|| {
            "Could not decompress the gzip wrapper around this GVAS file.".to_string()
        }),
        Kind::ZlibGvas => try_inflate(buffer).ok_or_else(|| {
            "Could not decompress the zlib wrapper around this GVAS file.".to_string()
        }),
        _ => Ok(buffer.to_vec()),
    }
}

fn wrap(buffer: &[u8], kind: Kind) -> Result<Vec<u8>, String> {
    match kind {
        Kind::GzipGvas => {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            encoder
                .write_all(buffer)
                .and_then(|_| encoder.finish())
                .map_err(|e| format!("Could not gzip-wrap the encoded save: {e}"))
        }
        Kind::ZlibGvas => {
            let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
            encoder
                .write_all(buffer)
                .and_then(|_| encoder.finish())
                .map_err(|e| format!("Could not zlib-wrap the encoded save: {e}"))
        }
        _ => Ok(buffer.to_vec()),
    }
}

// Best effort engine version string, for example "UE5+Release-5.5".
fn engine_version_from_bytes(buffer: &[u8]) -> Option<String> {
    let head = &buffer[..buffer.len().min(1024)];
    let text: String = head.iter().map(|b| *b as char).collect();
    for marker in ["UE5+Release-", "UE4+Release-"] {
        if let Some(start) = text.find(marker) {
            let rest = &text[start + marker.len()..];
            let version: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '.')
                .collect();
            // Trim a trailing dot the take_while may have kept.
            let version = version.trim_end_matches('.');
            if version.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                return Some(format!("{marker}{version}"));
            }
        }
    }
    None
}

fn engine_version_from_json(value: &Value) -> Option<String> {
    let version = value.get("header")?.get("engine_version")?.as_str()?;
    let version = version.trim_start_matches('+');
    if version.is_empty() {
        None
    } else {
        Some(version.to_string())
    }
}

fn format_label(kind: Kind, buffer: &[u8], decoded: Option<&Value>) -> String {
    match kind {
        Kind::Gvas | Kind::GzipGvas | Kind::ZlibGvas => {
            let version = decoded.and_then(engine_version_from_json).or_else(|| {
                engine_version_from_bytes(&unwrap(buffer, kind).unwrap_or_else(|_| buffer.to_vec()))
            });
            let base = match version {
                Some(v) => format!("GVAS, {v}"),
                None => "GVAS".to_string(),
            };
            match kind.wrapper() {
                Some("gzip") => format!("{base} (gzip wrapped)"),
                Some("zlib") => format!("{base} (zlib wrapped)"),
                _ => base,
            }
        }
        Kind::Json => "JSON text".to_string(),
        Kind::Ini => "INI text".to_string(),
        Kind::Xml => "XML text".to_string(),
        Kind::Text => "Plain text".to_string(),
        Kind::Unknown => "Unknown binary".to_string(),
    }
}

// ------------------------------------------------------------ unknown view

fn extract_strings(buffer: &[u8], min_length: usize, limit: usize) -> Vec<String> {
    let mut strings = Vec::new();
    let mut current = String::new();
    for byte in buffer {
        if strings.len() >= limit {
            break;
        }
        if (32..127).contains(byte) {
            current.push(*byte as char);
        } else {
            if current.len() >= min_length {
                strings.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
        }
    }
    if current.len() >= min_length && strings.len() < limit {
        strings.push(current);
    }
    strings
}

fn hex_dump(buffer: &[u8], max_bytes: usize) -> String {
    let limit = buffer.len().min(max_bytes);
    let mut lines = Vec::new();
    let mut offset = 0;
    while offset < limit {
        let slice = &buffer[offset..(offset + 16).min(limit)];
        let hex = slice
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<Vec<_>>()
            .join(" ");
        let ascii: String = slice
            .iter()
            .map(|b| {
                if (32..127).contains(b) {
                    *b as char
                } else {
                    '.'
                }
            })
            .collect();
        lines.push(format!("{offset:08x}  {hex:<47}  {ascii}"));
        offset += 16;
    }
    if buffer.len() > limit {
        lines.push(format!(
            "... ({} more bytes not shown)",
            buffer.len() - limit
        ));
    }
    lines.join("\n")
}

fn unknown_view_text(buffer: &[u8]) -> String {
    let strings = extract_strings(buffer, 4, 200);
    let mut parts = vec![
        "This file is not a format the SAV Editor can decode.".to_string(),
        "It is not GVAS (Unreal Engine save), not gzip/zlib wrapped GVAS, and not text."
            .to_string(),
        "The view below is read-only and saving is disabled, so the file cannot be damaged here."
            .to_string(),
        "Use \"Open With\" and pick Hex Editor to inspect the raw bytes.".to_string(),
        String::new(),
        format!("File size: {} bytes", buffer.len()),
        String::new(),
        format!("Printable strings found ({} shown):", strings.len()),
    ];
    for s in &strings {
        parts.push(format!("  {s}"));
    }
    parts.push(String::new());
    parts.push("Hex dump preview:".to_string());
    parts.push(String::new());
    parts.push(hex_dump(buffer, 1024));
    parts.join("\n")
}

// -------------------------------------------------------------- type hints

// Type hints tell uesave the struct type inside Map and Set properties,
// where the save file itself carries no type context and guessing can fail.
// Each hint is one entry in uesave syntax, for example
// ".EnemiesKilled.Key=Guid". Hints are validated here before they reach
// uesave, so a malformed entry fails with a clear error instead of a
// confusing parse failure.
fn validate_type_hints(hints: &Value) -> Result<Vec<String>, String> {
    if hints.is_null() {
        return Ok(Vec::new());
    }
    let array = hints.as_array().ok_or_else(|| {
        "savEditor.typeHints must be an array of strings, for example [\".EnemiesKilled.Key=Guid\"]."
            .to_string()
    })?;
    let mut out = Vec::new();
    for hint in array {
        let hint = hint.as_str().ok_or_else(|| {
            "savEditor.typeHints entries must be non-empty strings, for example \".EnemiesKilled.Key=Guid\"."
                .to_string()
        })?;
        if hint.trim().is_empty() {
            return Err(
                "savEditor.typeHints entries must be non-empty strings, for example \".EnemiesKilled.Key=Guid\"."
                    .to_string(),
            );
        }
        let trimmed = hint.trim();
        if !is_valid_type_hint(trimmed) {
            return Err(format!(
                "Invalid savEditor.typeHints entry \"{hint}\". Expected uesave syntax like \
                 \".EnemiesKilled.Key=Guid\": a dotted property path, an equals sign, and a \
                 type name, with no spaces."
            ));
        }
        out.push(trimmed.to_string());
    }
    Ok(out)
}

fn is_valid_type_hint(hint: &str) -> bool {
    // Equivalent of the old JS pattern:
    // /^\.?[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*=[A-Za-z][A-Za-z0-9_]*$/
    let Some((path, ty)) = hint.split_once('=') else {
        return false;
    };
    if ty.is_empty()
        || !ty.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        || !ty.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return false;
    }
    let path = path.strip_prefix('.').unwrap_or(path);
    !path.is_empty()
        && path.split('.').all(|part| {
            !part.is_empty() && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

fn build_types(hints: &[String]) -> uesave::Types {
    let mut types = uesave::Types::new();
    for hint in hints {
        if let Some((path, ty)) = hint.split_once('=') {
            // uesave looks hints up by scope path, components joined with
            // dots and no leading dot. Register both spellings so a hint
            // written either way, as in the CLI examples, still matches.
            types.add(path.to_string(), uesave::StructType::from(ty));
            types.add(
                path.trim_start_matches('.').to_string(),
                uesave::StructType::from(ty),
            );
        }
    }
    types
}

// ------------------------------------------------------------------- GVAS

// uesave reports guessed struct types on stderr, which is a no-op in
// WebAssembly, so warnings are derived from the decoded document instead:
// Map and Set schemas whose struct type is still unspecified were guessed,
// and Raw properties could not be parsed into a typed value at all.
fn collect_warnings(value: &Value, hints: &[String]) -> String {
    let mut warnings = Vec::new();
    if let Some(schemas) = value
        .get("schemas")
        .and_then(|s| s.get("schemas"))
        .and_then(|s| s.as_object())
    {
        for (path, schema) in schemas {
            if let Some(data) = schema.get("data") {
                check_schema_data(path, data, hints, &mut warnings);
            }
        }
    }
    collect_raw_warnings(value.get("root"), "root", &mut warnings);
    warnings.join("\n")
}

fn check_schema_data(path: &str, data: &Value, hints: &[String], warnings: &mut Vec<String>) {
    if let Some(map) = data.get("Map") {
        for side in ["key_type", "value_type"] {
            if let Some(inner) = map.get(side) {
                check_container_side(path, inner, hints, warnings);
            }
        }
    } else if let Some(set) = data.get("Set") {
        if let Some(inner) = set.get("key_type") {
            check_container_side(path, inner, hints, warnings);
        }
    } else if let Some(array) = data.get("Array") {
        check_schema_data(path, array, hints, warnings);
    }
}

fn check_container_side(path: &str, data: &Value, hints: &[String], warnings: &mut Vec<String>) {
    if let Some(struct_data) = data.get("Struct") {
        let struct_type = struct_data.get("struct_type");
        let unspecified = matches!(struct_type, Some(Value::Object(map)) if map.get("Struct").is_some_and(|v| v.is_null()));
        if unspecified {
            let hinted = hints.iter().any(|h| {
                h.split_once('=')
                    .is_some_and(|(p, _)| p.trim_start_matches('.').starts_with(path))
            });
            if !hinted {
                warnings.push(format!(
                    "Struct type inside \"{path}\" was guessed by uesave. If the values look wrong, \
                     set savEditor.typeHints for this path and reopen the file."
                ));
            }
        }
    }
}

fn collect_raw_warnings(node: Option<&Value>, trail: &str, warnings: &mut Vec<String>) {
    let Some(node) = node else { return };
    match node {
        Value::Object(map) => {
            if let Some(raw) = map.get("Raw") {
                if raw.is_array() && map.len() == 1 {
                    warnings.push(format!(
                        "Property at {trail} could not be parsed into a typed value and is shown as raw bytes."
                    ));
                    return;
                }
            }
            for (key, child) in map {
                collect_raw_warnings(Some(child), &format!("{trail}.{key}"), warnings);
            }
        }
        Value::Array(items) => {
            for (i, child) in items.iter().enumerate() {
                collect_raw_warnings(Some(child), &format!("{trail}[{i}]"), warnings);
            }
        }
        _ => {}
    }
}

fn decode_gvas(inner: &[u8], hints: &[String]) -> Result<(String, Value, String), String> {
    let save = uesave::SaveReader::new()
        .types(build_types(hints))
        .read(Cursor::new(inner))
        .map_err(|e| {
            format!(
                "uesave could not decode this GVAS file: {e}\n\
                 If this save has Map or Set properties with struct types the file does not store, \
                 set savEditor.typeHints (for example \".EnemiesKilled.Key=Guid\") and reopen the file."
            )
        })?;
    let value = serde_json::to_value(&save)
        .map_err(|e| format!("Could not convert the decoded save to JSON: {e}"))?;
    let text = serde_json::to_string_pretty(&value)
        .map_err(|e| format!("Could not convert the decoded save to JSON: {e}"))?;
    let warnings = collect_warnings(&value, hints);
    Ok((format!("{text}\n"), value, warnings))
}

fn encode_gvas(text: &str) -> Result<Vec<u8>, String> {
    // Validate JSON first so the error points at the edit, not at uesave.
    let value: Value =
        serde_json::from_str(text).map_err(|e| format!("Invalid JSON, file not saved: {e}"))?;
    let save: uesave::Save = serde_json::from_value(value).map_err(|e| {
        format!("uesave could not encode this JSON back to GVAS, file not saved: {e}")
    })?;
    let mut out = Vec::new();
    save.write(&mut out).map_err(|e| {
        format!("uesave could not encode this JSON back to GVAS, file not saved: {e}")
    })?;
    if !is_gvas(&out) {
        return Err("uesave did not produce a GVAS file, file not saved.".to_string());
    }
    Ok(out)
}

// ------------------------------------------------------------ decode/encode

#[derive(Serialize)]
struct Decoded {
    format: FormatOut,
    label: String,
    text: String,
    editable: bool,
    warnings: String,
}

#[derive(Serialize)]
struct FormatOut {
    kind: &'static str,
    wrapper: Option<&'static str>,
}

fn decode_buffer(buffer: &[u8], hints: &[String]) -> Result<Decoded, String> {
    let kind = detect_format(buffer);
    if kind.is_gvas() {
        let inner = unwrap(buffer, kind)?;
        let (text, value, warnings) = decode_gvas(&inner, hints)?;
        return Ok(Decoded {
            format: FormatOut {
                kind: kind.as_str(),
                wrapper: kind.wrapper(),
            },
            label: format_label(kind, buffer, Some(&value)),
            text,
            editable: true,
            warnings,
        });
    }
    if kind == Kind::Unknown {
        return Ok(Decoded {
            format: FormatOut {
                kind: kind.as_str(),
                wrapper: None,
            },
            label: format_label(kind, buffer, None),
            text: unknown_view_text(buffer),
            editable: false,
            warnings: String::new(),
        });
    }
    let raw_text = decode_text(buffer).unwrap_or_default();
    let text = if kind == Kind::Json {
        let stripped = raw_text.strip_prefix('\u{feff}').unwrap_or(&raw_text);
        let value: Value = serde_json::from_str(stripped)
            .map_err(|e| format!("Invalid JSON in this file: {e}"))?;
        format!(
            "{}\n",
            serde_json::to_string_pretty(&value)
                .map_err(|e| format!("Could not pretty-print this JSON file: {e}"))?
        )
    } else {
        raw_text
    };
    Ok(Decoded {
        format: FormatOut {
            kind: kind.as_str(),
            wrapper: None,
        },
        label: format_label(kind, buffer, None),
        text,
        editable: true,
        warnings: String::new(),
    })
}

fn encode_text(text: &str, kind: Kind) -> Result<Vec<u8>, String> {
    if kind == Kind::Unknown {
        return Err("Unknown binary format: saving is disabled for this file.".to_string());
    }
    if kind.is_gvas() {
        let inner = encode_gvas(text)?;
        return wrap(&inner, kind);
    }
    if kind == Kind::Json {
        serde_json::from_str::<Value>(text)
            .map_err(|e| format!("Invalid JSON, file not saved: {e}"))?;
    }
    Ok(text.as_bytes().to_vec())
}

// ------------------------------------------------------- round-trip compare

// Numbers compare with a small tolerance. uesave does not always re-parse
// a printed double to the exact same bits: a real CASE Settings.sav value
// 0.9932500123977661 came back as 0.993250012397766 after encode and
// decode, a 1 ULP shift (about 1e-16 relative). Strict comparison rejected
// every save of that file. The tolerance below is far above that shift and
// far below float32 epsilon or any edit a user would make, so a real value
// change still fails the check.
fn numbers_close(a: f64, b: f64) -> bool {
    if a == b {
        return true;
    }
    if !a.is_finite() || !b.is_finite() {
        return false;
    }
    (a - b).abs() <= NUMBER_TOLERANCE * 1.0_f64.max(a.abs()).max(b.abs())
}

struct Difference {
    path: String,
    expected: Option<Value>,
    actual: Option<Value>,
}

// Structural comparison of two parsed JSON values. Strings, keys, array
// order, and structure must match exactly, numbers use numbers_close.
// Returns the first difference found so the error message can name it.
fn find_first_difference(expected: &Value, actual: &Value, trail: &str) -> Option<Difference> {
    let here = if trail.is_empty() { "(root)" } else { trail };
    let child = |key: &str| {
        if trail.is_empty() {
            key.to_string()
        } else {
            format!("{trail}.{key}")
        }
    };
    if let (Some(a), Some(b)) = (expected.as_f64(), actual.as_f64()) {
        if expected.is_number() && actual.is_number() {
            return if numbers_close(a, b) {
                None
            } else {
                Some(Difference {
                    path: here.to_string(),
                    expected: Some(expected.clone()),
                    actual: Some(actual.clone()),
                })
            };
        }
    }
    match (expected, actual) {
        (Value::Array(exp), Value::Array(act)) => {
            if exp.len() != act.len() {
                return Some(Difference {
                    path: child("length"),
                    expected: Some(json!(exp.len())),
                    actual: Some(json!(act.len())),
                });
            }
            for (i, (e, a)) in exp.iter().zip(act.iter()).enumerate() {
                if let Some(diff) = find_first_difference(e, a, &format!("{here}[{i}]")) {
                    return Some(diff);
                }
            }
            None
        }
        (Value::Object(exp), Value::Object(act)) => {
            let mut keys: Vec<&String> = exp.keys().collect();
            keys.sort();
            let mut actual_keys: Vec<&String> = act.keys().collect();
            actual_keys.sort();
            for key in &keys {
                if !act.contains_key(*key) {
                    return Some(Difference {
                        path: child(key),
                        expected: exp.get(*key).cloned(),
                        actual: None,
                    });
                }
            }
            for key in &actual_keys {
                if !exp.contains_key(*key) {
                    return Some(Difference {
                        path: child(key),
                        expected: None,
                        actual: act.get(*key).cloned(),
                    });
                }
            }
            for key in keys {
                if let Some(diff) = find_first_difference(&exp[key], &act[key], &child(key)) {
                    return Some(diff);
                }
            }
            None
        }
        _ => {
            if expected == actual {
                None
            } else {
                Some(Difference {
                    path: here.to_string(),
                    expected: Some(expected.clone()),
                    actual: Some(actual.clone()),
                })
            }
        }
    }
}

fn describe_value(value: &Option<Value>) -> String {
    match value {
        None => "(missing)".to_string(),
        Some(v) => {
            let text = v.to_string();
            if text.chars().count() > 120 {
                format!("{}...", text.chars().take(117).collect::<String>())
            } else {
                text
            }
        }
    }
}

// Checks that encoded bytes decode back to the same content the user saved.
fn verify_encoded(
    encoded: &[u8],
    saved_text: &str,
    kind: Kind,
    hints: &[String],
) -> Result<(), String> {
    let decoded = decode_buffer(encoded, hints)?;
    if kind.is_json() {
        let saved: Value = serde_json::from_str(saved_text)
            .map_err(|e| format!("Invalid JSON, file not saved: {e}"))?;
        let back: Value = serde_json::from_str(&decoded.text)
            .map_err(|e| format!("Round-trip check failed: decoded JSON is invalid: {e}"))?;
        if let Some(diff) = find_first_difference(&saved, &back, "") {
            return Err(format!(
                "Round-trip check failed: the encoded file does not decode back to the JSON you saved. \
                 First difference at {}: saved {}, decoded back {}. Original file left untouched.",
                diff.path,
                describe_value(&diff.expected),
                describe_value(&diff.actual)
            ));
        }
    } else if decoded.text != saved_text {
        let saved_lines: Vec<&str> = saved_text.split('\n').collect();
        let decoded_lines: Vec<&str> = decoded.text.split('\n').collect();
        let mut line = 0;
        while line < saved_lines.len().max(decoded_lines.len())
            && saved_lines.get(line) == decoded_lines.get(line)
        {
            line += 1;
        }
        return Err(format!(
            "Round-trip check failed: the encoded file does not decode back to the text you saved. \
             First difference at line {}: saved {}, decoded back {}. Original file left untouched.",
            line + 1,
            describe_value(&saved_lines.get(line).map(|s| json!(s))),
            describe_value(&decoded_lines.get(line).map(|s| json!(s)))
        ));
    }
    Ok(())
}

// --------------------------------------------------------------------- ABI

fn result_buffer(header: Value, payload: &[u8]) -> *mut u8 {
    let header_bytes = header.to_string().into_bytes();
    let total = 4 + header_bytes.len() + payload.len();
    let mut buffer = Vec::with_capacity(total);
    buffer.extend_from_slice(&(header_bytes.len() as u32).to_le_bytes());
    buffer.extend_from_slice(&header_bytes);
    buffer.extend_from_slice(payload);
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

fn ok_result(header: Value, payload: &[u8]) -> *mut u8 {
    let mut header = header;
    if let Value::Object(map) = &mut header {
        map.insert("ok".to_string(), json!(true));
    }
    result_buffer(header, payload)
}

fn err_result(error: String) -> *mut u8 {
    result_buffer(json!({ "ok": false, "error": error }), &[])
}

#[allow(clippy::not_unsafe_ptr_arg_deref)]
/// Allocates a buffer the shell can write input into. Pair with sav_dealloc.
#[no_mangle]
pub extern "C" fn sav_alloc(len: usize) -> *mut u8 {
    let mut buffer = Vec::with_capacity(len);
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

/// Frees a buffer from sav_alloc or a result buffer from a sav_* call.
/// The shell passes the exact length it allocated or read.
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn sav_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    unsafe {
        drop(Vec::from_raw_parts(ptr, 0, len));
    }
}

unsafe fn input_slice<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if ptr.is_null() || len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len)
    }
}

fn parse_hints(ptr: *const u8, len: usize) -> Result<Vec<String>, String> {
    let bytes = unsafe { input_slice(ptr, len) };
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let value: Value = serde_json::from_slice(bytes)
        .map_err(|e| format!("savEditor.typeHints could not be read: {e}"))?;
    validate_type_hints(&value)
}

/// Decodes file bytes. Input: raw bytes plus a JSON array of type hints.
/// Result header: { ok, format, label, text, editable, warnings }.
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn sav_decode(
    ptr: *const u8,
    len: usize,
    hints_ptr: *const u8,
    hints_len: usize,
) -> *mut u8 {
    let buffer = unsafe { input_slice(ptr, len) };
    let result = parse_hints(hints_ptr, hints_len).and_then(|hints| decode_buffer(buffer, &hints));
    match result {
        Ok(decoded) => match serde_json::to_value(&decoded) {
            Ok(header) => ok_result(header, &[]),
            Err(e) => err_result(format!("Could not serialize the decoded result: {e}")),
        },
        Err(e) => err_result(e),
    }
}

/// Detects the format kind of file bytes without decoding.
/// Result header: { ok, kind, wrapper }.
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn sav_detect(ptr: *const u8, len: usize) -> *mut u8 {
    let buffer = unsafe { input_slice(ptr, len) };
    let kind = detect_format(buffer);
    ok_result(
        json!({ "kind": kind.as_str(), "wrapper": kind.wrapper() }),
        &[],
    )
}

#[derive(serde::Deserialize)]
struct EncodeRequest {
    text: String,
    kind: String,
    #[serde(default)]
    type_hints: Value,
}

/// Encodes edited text back to file bytes and runs the round-trip check
/// before returning, so the shell only writes bytes that are proven good.
/// Input: JSON { text, kind, type_hints }. Result payload: encoded bytes.
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn sav_encode(ptr: *const u8, len: usize) -> *mut u8 {
    let bytes = unsafe { input_slice(ptr, len) };
    let result = (|| -> Result<Vec<u8>, String> {
        let request: EncodeRequest = serde_json::from_slice(bytes)
            .map_err(|e| format!("Encode request could not be read: {e}"))?;
        let kind = Kind::from_str(&request.kind)
            .ok_or_else(|| format!("Unknown format kind \"{}\", file not saved.", request.kind))?;
        let hints = validate_type_hints(&request.type_hints)?;
        let encoded = encode_text(&request.text, kind)?;
        verify_encoded(&encoded, &request.text, kind, &hints)?;
        Ok(encoded)
    })();
    match result {
        Ok(encoded) => ok_result(json!({ "bytes": encoded.len() }), &encoded),
        Err(e) => err_result(e),
    }
}

/// Validates type hints without decoding. Input: JSON array of hints.
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn sav_validate_hints(ptr: *const u8, len: usize) -> *mut u8 {
    match parse_hints(ptr, len) {
        Ok(hints) => ok_result(json!({ "hints": hints }), &[]),
        Err(e) => err_result(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &[u8] = include_bytes!("../../test/fixtures/PropPack.sav");

    fn hints(value: Value) -> Vec<String> {
        validate_type_hints(&value).unwrap()
    }

    #[test]
    fn detects_formats_by_magic_bytes() {
        assert_eq!(detect_format(FIXTURE), Kind::Gvas);
        assert_eq!(
            detect_format(&wrap(FIXTURE, Kind::GzipGvas).unwrap()),
            Kind::GzipGvas
        );
        assert_eq!(
            detect_format(&wrap(FIXTURE, Kind::ZlibGvas).unwrap()),
            Kind::ZlibGvas
        );
        assert_eq!(detect_format(br#"{"a":1}"#), Kind::Json);
        assert_eq!(detect_format(b"[Video]\nBrightness=0.8\n"), Kind::Ini);
        assert_eq!(detect_format(b"<?xml version=\"1.0\"?><root/>"), Kind::Xml);
        assert_eq!(detect_format(b"just some words\n"), Kind::Text);
        assert_eq!(detect_format(&[0, 1, 2, 3, 255, 254, 0, 9]), Kind::Unknown);
    }

    #[test]
    fn gvas_round_trip_is_byte_identical() {
        let decoded = decode_buffer(FIXTURE, &[]).unwrap();
        assert!(decoded.editable);
        assert!(
            decoded.label.contains("UE4+Release-4.25"),
            "{}",
            decoded.label
        );
        let encoded = encode_text(&decoded.text, Kind::Gvas).unwrap();
        assert_eq!(encoded, FIXTURE);
        verify_encoded(&encoded, &decoded.text, Kind::Gvas, &[]).unwrap();
    }

    #[test]
    fn gzip_and_zlib_wrappers_round_trip() {
        for kind in [Kind::GzipGvas, Kind::ZlibGvas] {
            let wrapped = wrap(FIXTURE, kind).unwrap();
            let decoded = decode_buffer(&wrapped, &[]).unwrap();
            assert_eq!(decoded.format.kind, kind.as_str());
            assert!(decoded.label.contains("wrapped"), "{}", decoded.label);
            let encoded = encode_text(&decoded.text, kind).unwrap();
            assert_eq!(detect_format(&encoded), kind);
            assert_eq!(unwrap(&encoded, kind).unwrap(), FIXTURE);
            verify_encoded(&encoded, &decoded.text, kind, &[]).unwrap();
        }
    }

    #[test]
    fn json_ini_xml_text_round_trip() {
        let decoded = decode_buffer(br#"{"brightness":0.5}"#, &[]).unwrap();
        assert!(decoded.text.contains("\n  \"brightness\": 0.5"));
        let edited = decoded.text.replace("0.5", "0.9");
        let encoded = encode_text(&edited, Kind::Json).unwrap();
        verify_encoded(&encoded, &edited, Kind::Json, &[]).unwrap();

        let decoded = decode_buffer(b"[Video]\nBrightness=0.5\n", &[]).unwrap();
        assert_eq!(decoded.format.kind, "ini");
        let encoded = encode_text(&decoded.text.replace("0.5", "1.0"), Kind::Ini).unwrap();
        assert!(String::from_utf8(encoded)
            .unwrap()
            .contains("Brightness=1.0"));

        assert_eq!(
            decode_buffer(b"<root><a>1</a></root>", &[])
                .unwrap()
                .format
                .kind,
            "xml"
        );
        assert_eq!(
            decode_buffer(b"hello world\n", &[]).unwrap().format.kind,
            "text"
        );
    }

    #[test]
    fn unknown_binary_is_read_only() {
        let blob: Vec<u8> = [
            vec![0, 159, 146, 150, 0, 1, 2, 3],
            b"PlayerNameTestString".to_vec(),
            vec![0, 0, 255],
        ]
        .concat();
        let decoded = decode_buffer(&blob, &[]).unwrap();
        assert!(!decoded.editable);
        assert!(decoded.text.contains("PlayerNameTestString"));
        assert!(decoded.text.contains("Hex dump preview"));
        assert!(encode_text(&decoded.text, Kind::Unknown).is_err());
    }

    #[test]
    fn invalid_json_edit_is_rejected() {
        let err = encode_text("{ this is not json", Kind::Gvas).unwrap_err();
        assert!(err.contains("Invalid JSON"), "{err}");
    }

    #[test]
    fn number_tolerance_and_first_difference() {
        let one_ulp = 1.0 + f64::EPSILON;
        assert!(find_first_difference(
            &json!({"root": {"properties": {"Sensitivity_0": one_ulp}}}),
            &json!({"root": {"properties": {"Sensitivity_0": 1}}}),
            ""
        )
        .is_none());
        assert!(find_first_difference(
            &json!({"value": 100}),
            &json!({"value": 100.0 + 5e-11}),
            ""
        )
        .is_none());
        let outside =
            find_first_difference(&json!({"value": 100}), &json!({"value": 100.0 + 5e-9}), "")
                .unwrap();
        assert_eq!(outside.path, "value");
        let string_diff =
            find_first_difference(&json!({"name": "abc"}), &json!({"name": "abd"}), "").unwrap();
        assert_eq!(string_diff.path, "name");
        let missing =
            find_first_difference(&json!({"a": {"b": 1}}), &json!({"a": {}}), "").unwrap();
        assert_eq!(missing.path, "a.b");
    }

    #[test]
    fn round_trip_error_names_first_difference() {
        let err = verify_encoded(
            br#"{"root":{"properties":{"Brightness_0":2}}}"#,
            r#"{"root":{"properties":{"Brightness_0":1}}}"#,
            Kind::Json,
            &[],
        )
        .unwrap_err();
        assert!(err.contains("root.properties.Brightness_0"), "{err}");
        assert!(err.contains("saved 1"), "{err}");
        assert!(err.contains("decoded back 2"), "{err}");
    }

    #[test]
    fn type_hints_validated_and_applied() {
        assert_eq!(
            hints(json!([
                ".EnemiesKilled.Key=Guid",
                "UnlockedItemSkins.Skins=Guid"
            ])),
            vec![".EnemiesKilled.Key=Guid", "UnlockedItemSkins.Skins=Guid"]
        );
        for bad in [
            json!([""]),
            json!(["   "]),
            json!(["no-equals-sign"]),
            json!([".Path = Guid"]),
            json!(["-t"]),
            json!([42]),
            json!("not-an-array"),
        ] {
            let err = validate_type_hints(&bad).unwrap_err();
            assert!(err.contains("typeHints"), "{err}");
        }
        // A valid hint reaches uesave and decoding still succeeds.
        let decoded = decode_buffer(FIXTURE, &hints(json!([".EnemiesKilled.Key=Guid"]))).unwrap();
        assert!(decoded.editable);
    }
}
