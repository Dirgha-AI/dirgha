//! Local llama.cpp HTTP backend for real GGUF text generation.
//!
//! Uses only std::net + serde_json already in the workspace. It does NOT pretend
//! to be a layer-slice executor: it calls a local llama-server and returns the
//! generated text. Pipeline-parallel layer execution still needs a native binding.

use serde::Deserialize;
use std::env;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum BackendError {
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid HTTP response: {0}")]
    Http(String),
    #[error("serialization error: {0}")]
    Serialization(#[from] serde_json::Error),
    #[error("generation returned empty content")]
    Empty,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Generation {
    pub content: String,
    #[serde(default)]
    pub tokens_predicted: u32,
    #[serde(default)]
    pub tokens_evaluated: u32,
    #[serde(default)]
    pub model: String,
}

#[derive(Debug, Clone)]
pub struct LlamaHttpBackend {
    pub host: String,
    pub port: u16,
}

impl Default for LlamaHttpBackend {
    fn default() -> Self {
        Self {
            host: env::var("DIRGHA_LLAMA_HOST").unwrap_or_else(|_| "127.0.0.1".into()),
            port: env::var("DIRGHA_LLAMA_PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(54130),
        }
    }
}

impl LlamaHttpBackend {
    pub fn new(host: &str, port: u16) -> Self {
        Self { host: host.to_string(), port }
    }

    fn request(&self, path: &str, body: &str) -> Result<String, BackendError> {
        let mut stream = TcpStream::connect((self.host.as_str(), self.port))?;
        stream.set_read_timeout(Some(Duration::from_secs(120)))?;
        let auth = env::var("DIRGHA_LLAMA_API_KEY")
            .map(|k| format!("Authorization: Bearer {}\r\n", k))
            .unwrap_or_default();
        let req = format!(
            "POST {path} HTTP/1.1\r\nHost: {host}:{port}\r\nContent-Type: application/json\r\nContent-Length: {len}\r\n{auth}Connection: close\r\n\r\n{body}",
            path = path, host = self.host, port = self.port, len = body.len(),
            auth = auth, body = body
        );
        stream.write_all(req.as_bytes())?;
        stream.flush()?;
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw)?;
        let text = String::from_utf8_lossy(&raw);
        let (head, body) = text.split_once("\r\n\r\n")
            .ok_or_else(|| BackendError::Http("no header separator".into()))?;
        if !head.starts_with("HTTP/1.1 200") && !head.starts_with("HTTP/1.0 200") {
            return Err(BackendError::Http(head.lines().next().unwrap_or("").to_string()));
        }
        Ok(body.to_string())
    }

    pub fn health(&self) -> Result<bool, BackendError> {
        let mut stream = TcpStream::connect((self.host.as_str(), self.port))?;
        stream.set_read_timeout(Some(Duration::from_secs(5)))?;
        let auth = env::var("DIRGHA_LLAMA_API_KEY")
            .map(|k| format!("Authorization: Bearer {}\r\n", k))
            .unwrap_or_default();
        let req = format!("GET /health HTTP/1.1\r\nHost: {}:{}\r\n{}Connection: close\r\n\r\n",
                          self.host, self.port, auth);
        stream.write_all(req.as_bytes())?;
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw)?;
        let text = String::from_utf8_lossy(&raw);
        Ok(text.contains("\"status\":\"ok\""))
    }

    /// Generates from a prompt. `activation` is interpreted as UTF-8 text.
    pub fn forward(&self, activation: &[u8], max_tokens: u32) -> Result<Generation, BackendError> {
        let prompt = std::str::from_utf8(activation)
            .map_err(|e| BackendError::Http(format!("activation is not UTF-8: {}", e)))?;
        let body = serde_json::json!({"prompt": prompt, "n_predict": max_tokens}).to_string();
        let text = self.request("/completion", &body)?;
        let result: Generation = serde_json::from_str(&text)?;
        if result.content.trim().is_empty() {
            return Err(BackendError::Empty);
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_generation_response() {
        let json = r#"{"content":"MODEL_OK","tokens_predicted":4,"tokens_evaluated":7,"model":"tiny.gguf"}"#;
        let g: Generation = serde_json::from_str(json).unwrap();
        assert_eq!(g.content, "MODEL_OK");
        assert_eq!(g.tokens_predicted, 4);
    }

    #[test]
    #[ignore = "requires a running llama-server on DIRGHA_LLAMA_PORT"]
    fn real_local_inference() {
        let backend = LlamaHttpBackend::default();
        assert!(backend.health().unwrap());
        let result = backend.forward(b"Say exactly: MODEL_OK", 16).unwrap();
        assert!(!result.content.is_empty());
        assert!(result.tokens_predicted > 0);
        println!("REAL OUTPUT: {}", result.content);
    }
}
