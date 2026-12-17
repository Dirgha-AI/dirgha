//! Savvy core — super-light fast Rust voice-first computer-use engine.
//! Zero dependencies. Patterns adapted from Freefall (MIT), localdive
//! (Apache-2.0), Winfall (MIT), DeskDive (MIT OR Apache-2.0); see
//! ../research/skydive-alternatives/ARCH-PATTERNS.md. Session governance
//! generalised from Sancho voice-agent; receipts follow Dirgha Science.

pub mod approval;
pub mod decider;
pub mod devices;
pub mod executor;
pub mod gate;
pub mod grammar;
pub mod instant;
pub mod mcp_tools;
pub mod perception;
pub mod providers;
pub mod receipts;
pub mod session;
pub mod session_log;
pub mod sha256;
pub mod verify;
pub mod voice;

pub const VERSION: &str = "0.1.0";
