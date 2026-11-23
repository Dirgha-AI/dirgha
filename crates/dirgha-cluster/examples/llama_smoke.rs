//! Real inference smoke test against a local llama-server.
//! Start: llama-server -m <model.gguf> --host 127.0.0.1 --port 54130
//! Run:   cargo run -p dirgha-cluster --example llama_smoke
use dirgha_cluster::backend::LlamaHttpBackend;

fn main() {
    let backend = LlamaHttpBackend::default();
    match backend.health() {
        Ok(true) => println!("health: ok"),
        Ok(false) => { println!("health: unavailable"); return; }
        Err(e) => { println!("health error: {e}"); return; }
    }
    match backend.forward(b"Say exactly: MODEL_OK", 16) {
        Ok(result) => println!("REAL_OUTPUT={:?} tokens={} model={}", result.content.trim(),
                            result.tokens_predicted, result.model),
        Err(e) => println!("generation error: {e}"),
    }
}
