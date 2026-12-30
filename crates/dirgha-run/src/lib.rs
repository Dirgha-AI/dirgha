//! Dirgha Run spike — sovereign local inference runtime.
//!
//! The crate is the narrow proof of the Dirgha Inference feasibility plan:
//! an engine trait, an embedded llama.cpp/ggml backend behind the `llama`
//! feature, a deterministic scripted engine for hermetic tests, deterministic
//! replay, the Lokahi tool-call gate and signed inference receipts.

pub mod daemon;
pub mod engine;
pub mod gate;
pub mod llama;
pub mod mock;
pub mod pipeline;
pub mod receipt;
pub mod replay;
pub mod toolcall;

pub use daemon::{bind_listener, is_loopback_bind, serve, serve_listener, DaemonConfig};
pub use engine::{
    determinism_hash, ChatMessage, Device, EngineCapabilities, EngineError, EngineHealth,
    EngineMetrics, FinishReason, GenerateRequest, GenerateResult, InferenceEngine, LoadOptions,
    ModelHandle, ModelSpec, SamplingParams, TokenSink,
};
pub use gate::{evaluate_raw, evaluate_tool_call, policy_verdict, run_gated_tool_calls, GateDecision};
pub use llama::LlamaCppEngine;
pub use mock::ScriptedEngine;
pub use pipeline::{build_engine, run_once, EngineKind, RunConfig, RunError, RunOutcome};
pub use receipt::{
    generate_key_file, key_record, load_key_file, save_key_file, sign_inference_receipt,
    verify_inference_receipt, verify_inference_receipt_json, ReceiptKeyFile, RunReceiptError,
    VerifiedInference, INFERENCE_RECEIPT_KIND, INFERENCE_RECEIPT_SCHEMA,
};
pub use replay::{replay_records, ReplayLog, ReplayRecord, ReplayReport};
pub use toolcall::{
    parse_tool_calls, safety_class_for, StubExecutor, ToolCall, ToolExecution, ToolExecutor,
    WorkspaceToolExecutor,
};
