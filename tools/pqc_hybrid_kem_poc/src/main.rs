//! Run the hybrid KEM PoC and print the numbers the plan needs (sizes and timing).
//! `cargo run --release --manifest-path tools/pqc_hybrid_kem_poc/Cargo.toml`

use pqc_hybrid_kem_poc::*;
use rand_core::OsRng;
use std::time::Instant;

fn main() {
    let mut rng = OsRng;
    let rounds = 200u32;
    let mut keygen_us = 0u128;
    let mut msg1_us = 0u128;
    let mut respond_us = 0u128;
    let mut finish_us = 0u128;

    for _ in 0..rounds {
        let t = Instant::now();
        let initiator = Initiator::new(&mut rng);
        keygen_us += t.elapsed().as_micros();
        let t = Instant::now();
        let msg1 = initiator.message1();
        msg1_us += t.elapsed().as_micros();
        let t = Instant::now();
        let (msg2, responder_secret) = respond(&msg1, &mut rng).expect("respond");
        respond_us += t.elapsed().as_micros();
        let t = Instant::now();
        let initiator_secret = initiator.finish(&msg2).expect("finish");
        finish_us += t.elapsed().as_micros();
        assert_eq!(initiator_secret, responder_secret, "both sides must agree");
    }

    println!("hybrid: X25519 + ML-KEM-768 (Noise HFS shape, PoC combiner HKDF-SHA-256)");
    println!("msg1 = {MSG1_LEN} B (x25519 32 + ml-kem-768 ek 1184)");
    println!("msg2 = {MSG2_LEN} B (x25519 32 + ml-kem-768 ct 1088)");
    println!("ml-kem-768 dk = {MLKEM768_DK_LEN} B (ephemeral, never persisted)");
    println!("avg over {rounds} rounds:");
    println!("  initiator keygen : {:.1} us", keygen_us as f64 / rounds as f64);
    println!("  message1 build   : {:.1} us", msg1_us as f64 / rounds as f64);
    println!("  responder derive : {:.1} us", respond_us as f64 / rounds as f64);
    println!("  initiator finish : {:.1} us", finish_us as f64 / rounds as f64);
}
