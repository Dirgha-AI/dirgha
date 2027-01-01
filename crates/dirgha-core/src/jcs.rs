//! RFC 8785 JSON Canonicalization Scheme (JCS) for receipt digests.
//!
//! Rust mirror of the TypeScript `canonicalizeJcs` in `src/evidence/canonical.ts`
//! (re-exported through `src/receipts/canonical.ts`), which canonicalizes every
//! `dirgha.receipt/v1` payload before hashing and signing. It exists so offline
//! Rust verification can reproduce the exact bytes the TS side signs instead of
//! trusting a second, silently different serializer.
//!
//! # Coverage (honest subset statement)
//!
//! Implemented per RFC 8785:
//!
//! * **strings** (§3.2.2.2): `"` and `\` escaped; U+0008, U+0009, U+000A,
//!   U+000C and U+000D use the mandatory JSON short forms `\b`, `\t`, `\n`,
//!   `\f`, `\r`; the remaining U+0000..=U+001F characters use lowercase
//!   `\u00xx`; every other code point emitted as-is (UTF-8, no Unicode
//!   normalization);
//! * **numbers** (§3.2.2.3): IEEE-754 binary64 serialized with the ECMAScript
//!   `Number::toString` algorithm, `-0` as `0`, non-finite values rejected.
//!   Numbers are rounded to binary64 first, so integers beyond 2^53 lose
//!   precision exactly as they do in JavaScript; carry large identifiers as
//!   JSON strings;
//! * **object keys** (§3.2.3): sorted by UTF-16 code units of the unescaped
//!   key, not by UTF-8 bytes or code points;
//! * **arrays** keep their order; `true`, `false` and `null` are literals.
//!
//! Not applicable / not representable in this API: `serde_json::Value` cannot
//! hold non-finite numbers, imaginary values, `undefined`, or lone UTF-16
//! surrogates (Rust strings are valid UTF-8), so those inputs are rejected by
//! the parser before canonicalization rather than canonicalized.

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use thiserror::Error;

/// Failures that abort canonicalization instead of emitting non-JSON bytes.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum JcsError {
    #[error("JCS_NON_FINITE_NUMBER: RFC 8785 cannot serialize {0}")]
    NonFiniteNumber(&'static str),
}

/// Canonicalize a JSON value per RFC 8785.
///
/// Fails closed: a number that is not a finite binary64 is an error, never a
/// best-effort string.
pub fn canonicalize(value: &Value) -> Result<String, JcsError> {
    // Receipt payloads are small; one capacity guess avoids the repeated
    // grow-and-reallocate cycle a zero-capacity String would pay.
    let mut out = String::with_capacity(256);
    write_value(&mut out, value)?;
    Ok(out)
}

/// Canonicalize a JSON object while omitting one top-level field, without
/// cloning the object. This is the `JCS(receipt without "signature")` message a
/// `dirgha.receipt/v1` signature covers: the remaining keys are sorted exactly
/// as [`canonicalize`] sorts them. A non-object value canonicalizes unchanged.
pub fn canonicalize_without_field(value: &Value, field: &str) -> Result<String, JcsError> {
    let Value::Object(map) = value else {
        return canonicalize(value);
    };
    let mut keys: Vec<&String> = map.keys().filter(|key| key.as_str() != field).collect();
    keys.sort_by(|a, b| utf16_cmp(a, b));
    let mut out = String::with_capacity(256);
    out.push('{');
    for (idx, key) in keys.into_iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        write_string(&mut out, key);
        out.push(':');
        write_value(&mut out, &map[key])?;
    }
    out.push('}');
    Ok(out)
}

/// SHA-256 hex of [`canonicalize`]'s UTF-8 bytes.
///
/// This is the minimal canonical receipt digest: the Rust equivalent of
/// `payloadSha256` / `canonicalSha256` in `src/receipts/canonical.ts`, without
/// touching the existing `dirgha.host.receipt/v1` chain in [`crate::host`]
/// (which hashes newline-joined fields with BLAKE3, deliberately unchanged).
pub fn canonical_sha256_hex(value: &Value) -> Result<String, JcsError> {
    let canonical = canonicalize(value)?;
    Ok(hex::encode(Sha256::digest(canonical.as_bytes())))
}

/// ECMAScript `Number::toString` for a binary64 value (RFC 8785 §3.2.2.3).
///
/// Rejects `NaN` and the infinities: they have no JSON representation.
pub fn format_number(value: f64) -> Result<String, JcsError> {
    if value.is_nan() {
        return Err(JcsError::NonFiniteNumber("NaN"));
    }
    if value.is_infinite() {
        return Err(JcsError::NonFiniteNumber(if value > 0.0 {
            "Infinity"
        } else {
            "-Infinity"
        }));
    }
    if value == 0.0 {
        // Covers -0.0: RFC 8785 serializes it as "0".
        return Ok("0".to_string());
    }
    if value < 0.0 {
        return Ok(format!("-{}", format_number(-value)?));
    }

    // Rust's LowerExp prints the shortest decimal that round-trips, as
    // `[digits].[digits]e<exp>`; reformat those digits with ECMAScript's layout
    // rules (spec 7.1.12.1). Both algorithms pick the shortest round-trip
    // representation, so only the layout differs.
    let scientific = format!("{value:e}");
    let (mantissa, exponent) = scientific
        .split_once('e')
        .expect("LowerExp for f64 always emits an exponent");
    let exponent: i32 = exponent.parse().expect("LowerExp exponent is an integer");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = i32::try_from(digits.len()).expect("digit count fits in i32");
    let n = exponent + 1;

    let mut out = String::new();
    if k <= n && n <= 21 {
        // Digits followed by zeros: 1e+20 -> 100000000000000000000.
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        // Decimal point inside the digits: 1234.5.
        let split = usize::try_from(n).expect("n is positive");
        out.push_str(&digits[..split]);
        out.push('.');
        out.push_str(&digits[split..]);
    } else if -6 < n && n <= 0 {
        // Leading zeros: 0.002.
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        // Exponential form with an explicit sign: 1e+21, 1.5e-7.
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        if n - 1 >= 0 {
            out.push('+');
        } else {
            out.push('-');
        }
        let _ = write!(out, "{}", (n - 1).abs());
    }
    Ok(out)
}

fn write_value(out: &mut String, value: &Value) -> Result<(), JcsError> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(number) => {
            let as_f64 = number.as_f64().ok_or(JcsError::NonFiniteNumber("number"))?;
            out.push_str(&format_number(as_f64)?);
        }
        Value::String(string) => write_string(out, string),
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_value(out, item)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| utf16_cmp(a, b));
            out.push('{');
            for (idx, key) in keys.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_string(out, key);
                out.push(':');
                write_value(out, &map[key])?;
            }
            out.push('}');
        }
    }
    Ok(())
}

fn write_string(out: &mut String, value: &str) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{0009}' => out.push_str("\\t"),
            '\u{000a}' => out.push_str("\\n"),
            '\u{000c}' => out.push_str("\\f"),
            '\u{000d}' => out.push_str("\\r"),
            '\u{0000}'..='\u{001f}' => {
                let _ = write!(out, "\\u{:04x}", ch as u32);
            }
            other => out.push(other),
        }
    }
    out.push('"');
}

/// RFC 8785 §3.2.3 ordering: UTF-16 code units of the unescaped key.
fn utf16_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn canon(value: Value) -> String {
        canonicalize(&value).expect("test value is canonicalizable")
    }

    #[test]
    fn literals_and_containers() {
        assert_eq!(canon(json!(null)), "null");
        assert_eq!(canon(json!(true)), "true");
        assert_eq!(canon(json!(false)), "false");
        assert_eq!(canon(json!([])), "[]");
        assert_eq!(canon(json!({})), "{}");
        assert_eq!(canon(json!([null, true, false])), "[null,true,false]");
        assert_eq!(canon(json!([[], {}])), "[[],{}]");
        assert_eq!(
            canon(json!([3, 1, 2])),
            "[3,1,2]",
            "array order is preserved"
        );
    }

    #[test]
    fn strings_are_escaped_per_rfc_8785() {
        assert_eq!(canon(json!("hello")), "\"hello\"");
        assert_eq!(canon(json!("a\"b\\c")), "\"a\\\"b\\\\c\"");
        // U+0008/9/A/C/D use the mandatory JSON short forms ...
        assert_eq!(
            canon(json!("\u{0008}\u{0009}\u{000a}\u{000c}\u{000d}")),
            "\"\\b\\t\\n\\f\\r\""
        );
        // ... and every other C0 control uses lowercase \u00xx.
        assert_eq!(canon(json!("\u{0000}")), "\"\\u0000\"");
        assert_eq!(
            canon(json!("\u{0001}\u{0007}\u{000b}\u{000e}\u{001f}")),
            "\"\\u0001\\u0007\\u000b\\u000e\\u001f\""
        );
        // U+0020 and above pass through, including non-ASCII and DEL.
        assert_eq!(canon(json!("\u{007f}")), "\"\u{007f}\"");
        assert_eq!(canon(json!("€ é 😀")), "\"€ é 😀\"");
        // No Unicode normalization: NFC and NFD stay different bytes.
        assert_eq!(canon(json!("é")), "\"é\"");
        assert_eq!(canon(json!("e\u{0301}")), "\"e\u{0301}\"");
    }

    #[test]
    fn object_keys_sort_by_utf16_code_units() {
        // UTF-16 order: a < € (20ac) < 😀 (d83d de00) < U+E000.
        // Code-point order would put U+E000 before 😀; byte order would too.
        let value = json!({"\u{e000}": 1, "a": 2, "€": 3, "😀": 4});
        assert_eq!(canon(value), "{\"a\":2,\"€\":3,\"😀\":4,\"\u{e000}\":1}");
        // Nested objects sort too.
        assert_eq!(
            canon(json!({"z": {"b": 1, "a": 2}, "y": [ {"d": 1, "c": 2} ]})),
            "{\"y\":[{\"c\":2,\"d\":1}],\"z\":{\"a\":2,\"b\":1}}"
        );
    }

    #[test]
    fn numbers_follow_ecmascript_formatting() {
        let cases = [
            (0.0, "0"),
            (-0.0, "0"),
            (1.0, "1"),
            (-1.0, "-1"),
            (1.5, "1.5"),
            (4.5, "4.5"),
            (0.1, "0.1"),
            (0.002, "0.002"),
            (0.000001, "0.000001"),
            (1e-7, "1e-7"),
            (1e20, "100000000000000000000"),
            (1e21, "1e+21"),
            (1e30, "1e+30"),
            (1e-27, "1e-27"),
            (333333333.33333329, "333333333.3333333"),
            (9007199254740992.0, "9007199254740992"),
            (5e-324, "5e-324"),
            (f64::MAX, "1.7976931348623157e+308"),
        ];
        for (value, expected) in cases {
            assert_eq!(format_number(value).unwrap(), expected, "{value:?}");
        }
        assert_eq!(
            format_number(u64::MAX as f64).unwrap(),
            "18446744073709552000",
            "u64::MAX rounds to binary64 exactly as JavaScript does"
        );
    }

    #[test]
    fn canonicalize_without_field_matches_clone_and_remove() {
        let value = json!({
            "b": 2,
            "signature": "abc",
            "a": {"z": 1, "y": [true, null]},
            "\u{20ac}": 3,
            "\u{1f600}": 4,
            "\u{e000}": 5
        });
        let mut expected = value.clone();
        expected.as_object_mut().unwrap().remove("signature");
        assert_eq!(
            canonicalize_without_field(&value, "signature").unwrap(),
            canonicalize(&expected).unwrap()
        );
        assert_eq!(
            canonicalize_without_field(&value, "missing").unwrap(),
            canonicalize(&value).unwrap()
        );
        assert_eq!(
            canonicalize_without_field(&json!([1, 2]), "signature").unwrap(),
            "[1,2]"
        );
    }

    #[test]
    fn non_finite_numbers_fail_closed() {
        assert_eq!(
            format_number(f64::NAN),
            Err(JcsError::NonFiniteNumber("NaN"))
        );
        assert_eq!(
            format_number(f64::INFINITY),
            Err(JcsError::NonFiniteNumber("Infinity"))
        );
        assert_eq!(
            format_number(f64::NEG_INFINITY),
            Err(JcsError::NonFiniteNumber("-Infinity"))
        );
    }

    #[test]
    fn digest_is_sha256_of_canonical_bytes() {
        // SHA-256 of `{"a":1}` (the canonical form of {"a": 1}).
        assert_eq!(
            canonical_sha256_hex(&json!({"a": 1})).unwrap(),
            "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862"
        );
    }
}
