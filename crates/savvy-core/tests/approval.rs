use savvy::approval::{action_hash, hmac_sha256, Approval, ApprovalAuthority};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

const SECRET: &[u8] = b"0123456789abcdef";
const NOW: f64 = 1700000000.0;
const NONCE: &str = "00112233445566778899aabbccddeeff";

// Pinned by running the Python implementation (src/savvy/approval.py):
//   Action(kind="click", text="", target="Save"), secret=b"0123456789abcdef",
//   now=1700000000.0, ttl=120, nonce="00112233445566778899aabbccddeeff".
const PINNED_ACTION_HASH: &str = "c6229a05e4ca780c8b0bfca8c4cc2cb6de34013e2a4b55b8823d5b2f992bf91f";
const PINNED_EXPIRES_AT: f64 = 1700000120.0;
const PINNED_SIGNATURE: &str = "43034d2558208087b693747577f44719f9e1528513fd7dc34464ed081cf760b4";

fn authority() -> ApprovalAuthority {
    ApprovalAuthority::new(SECRET, 120).unwrap()
}

fn issued() -> (ApprovalAuthority, Approval) {
    let mut auth = authority();
    let approval = auth.issue("click", "", "Save", NOW, NONCE).unwrap();
    (auth, approval)
}

#[test]
fn hmac_rfc4231_case2() {
    let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
    assert_eq!(hex(&mac), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
}

#[test]
fn hmac_hashes_keys_longer_than_block() {
    // Python: hmac.new(b"x"*100, b"msg", hashlib.sha256).hexdigest()
    let mac = hmac_sha256(&[b'x'; 100], b"msg");
    assert_eq!(hex(&mac), "175fdb6d265014ec97161b4e45aff9df9ac4e7a6c4a89f63d30462ba21ef4b1b");
}

#[test]
fn action_hash_matches_python_json_canonicalisation() {
    // Python: Action(kind="type", text='a"b\nc\x01' + chr(233), target="x\\y")
    let text = "a\"b\nc\u{01}\u{e9}";
    assert_eq!(
        action_hash("type", text, "x\\y"),
        "b302fd579e34870942db09251da90acb168a02b1858ac252970db40147982844"
    );
}

#[test]
fn cross_core_matches_python() {
    let (_, approval) = issued();
    assert_eq!(action_hash("click", "", "Save"), PINNED_ACTION_HASH);
    assert_eq!(approval.action_hash, PINNED_ACTION_HASH);
    assert_eq!(approval.expires_at, PINNED_EXPIRES_AT);
    assert_eq!(approval.signature, PINNED_SIGNATURE);
}

#[test]
fn verifies_up_to_and_including_expiry() {
    let (auth, approval) = issued();
    assert!(auth.verify("click", "", "Save", &approval, NOW).is_ok());
    assert!(auth.verify("click", "", "Save", &approval, PINNED_EXPIRES_AT).is_ok());
}

#[test]
fn rejects_expired() {
    let (auth, approval) = issued();
    let err = auth.verify("click", "", "Save", &approval, PINNED_EXPIRES_AT + 1.0).unwrap_err();
    assert_eq!(err, "expired");
}

#[test]
fn rejects_wrong_action() {
    let (auth, approval) = issued();
    let err = auth.verify("click", "", "Cancel", &approval, NOW).unwrap_err();
    assert_eq!(err, "action mismatch");
}

#[test]
fn rejects_tampered_signature() {
    let (auth, mut approval) = issued();
    let first = approval.signature.remove(0);
    let replacement = if first == '0' { '1' } else { '0' };
    approval.signature.insert(0, replacement);
    let err = auth.verify("click", "", "Save", &approval, NOW).unwrap_err();
    assert_eq!(err, "bad signature");
}

#[test]
fn consume_is_single_use() {
    let (mut auth, approval) = issued();
    assert!(auth.consume("click", "", "Save", &approval, NOW).is_ok());
    assert_eq!(
        auth.consume("click", "", "Save", &approval, NOW).unwrap_err(),
        "already used"
    );
    assert_eq!(
        auth.verify("click", "", "Save", &approval, NOW).unwrap_err(),
        "already used"
    );
}

#[test]
fn fail_closed_on_empty_secret_or_zero_ttl() {
    assert!(ApprovalAuthority::new(b"", 120).is_err());
    assert!(ApprovalAuthority::new(SECRET, 0).is_err());
}

#[test]
fn rejects_short_or_non_hex_nonce() {
    let mut auth = authority();
    assert!(auth.issue("click", "", "Save", NOW, "001122334455667").is_err()); // 15 chars
    assert!(auth.issue("click", "", "Save", NOW, "zzzzzzzzzzzzzzzz").is_err());
    assert!(auth.issue("click", "", "Save", NOW, "0011223344556677").is_ok()); // exactly 16
}