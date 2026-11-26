//! High-level peer-to-peer distributed inference coordinator and worker engine.

use crate::discovery::{ClusterNode, ClusterTopology};
use crate::gguf::{GgufModelSummary, GgufReader};
use crate::partitioner::{partition_layers, NodePartition};
use crate::transport::{PacketType, TensorFrame};
use serde::{Deserialize, Serialize};
use std::fs::File;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum EngineError {
    #[error("Cluster has not been initialized")]
    NotInitialized,
    #[error("Model partition failed: {0}")]
    Partition(#[from] crate::partitioner::PartitionError),
    #[error("Node not found: {0}")]
    NodeNotFound(String),
    #[error("Inference step failed: {0}")]
    Execution(String),
    #[error("GGUF load failed: {0}")]
    GgufLoad(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClusterRole {
    Leader,
    Worker,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClusterStatus {
    pub cluster_id: String,
    pub cluster_name: String,
    pub role: ClusterRole,
    pub local_node_id: String,
    pub peer_count: usize,
    pub total_memory_gb: f64,
    pub assigned_layers: Option<crate::partitioner::LayerRange>,
    pub active_model: Option<String>,
}

pub struct ClusterEngine {
    pub topology: Option<ClusterTopology>,
    pub local_node: ClusterNode,
    pub role: ClusterRole,
    pub active_partitions: Vec<NodePartition>,
    pub active_model_id: Option<String>,
}

impl ClusterEngine {
    pub fn new_leader(cluster_name: &str, local_node: ClusterNode) -> Self {
        let topology = ClusterTopology::new(cluster_name, local_node.clone());
        Self {
            topology: Some(topology),
            local_node,
            role: ClusterRole::Leader,
            active_partitions: Vec::new(),
            active_model_id: None,
        }
    }

    pub fn new_worker(local_node: ClusterNode) -> Self {
        Self {
            topology: None,
            local_node,
            role: ClusterRole::Worker,
            active_partitions: Vec::new(),
            active_model_id: None,
        }
    }

    pub fn status(&self) -> ClusterStatus {
        let (cluster_id, cluster_name, peer_count, total_mem) = if let Some(topo) = &self.topology {
            (
                topo.cluster_id.clone(),
                topo.cluster_name.clone(),
                topo.nodes.len().saturating_sub(1),
                topo.total_cluster_memory() as f64 / (1024.0 * 1024.0 * 1024.0),
            )
        } else {
            ("unconnected".into(), "none".into(), 0, self.local_node.available_memory_bytes as f64 / (1024.0 * 1024.0 * 1024.0))
        };

        let assigned_layers = self.active_partitions
            .iter()
            .find(|p| p.node_id == self.local_node.node_id)
            .map(|p| p.layer_range);

        ClusterStatus {
            cluster_id,
            cluster_name,
            role: self.role,
            local_node_id: self.local_node.node_id.clone(),
            peer_count,
            total_memory_gb: (total_mem * 100.0).round() / 100.0,
            assigned_layers,
            active_model: self.active_model_id.clone(),
        }
    }

    pub fn load_and_partition_model(
        &mut self,
        model_id: &str,
        total_layers: usize,
        weight_bytes: u64,
    ) -> Result<Vec<NodePartition>, EngineError> {
        let topo = self.topology.as_ref().ok_or(EngineError::NotInitialized)?;
        let partitions = partition_layers(total_layers, weight_bytes, &topo.nodes)?;
        self.active_partitions = partitions.clone();
        self.active_model_id = Some(model_id.to_string());
        Ok(partitions)
    }

    /// Loads a GGUF model file and returns its parsed summary (architecture,
    /// layer count, embedding dimension, context length, tensor table).
    pub fn load_gguf_model(&mut self, path: &str) -> Result<GgufModelSummary, EngineError> {
        let mut file = File::open(path).map_err(|e| EngineError::GgufLoad(e.to_string()))?;
        GgufReader::parse_summary(&mut file).map_err(|e| EngineError::GgufLoad(e.to_string()))
    }

    /// Loads a GGUF model file, extracts real layer count and estimated weight
    /// bytes from its header, then partitions layers across the cluster
    /// proportional to each node's available memory.
    pub fn load_and_partition_gguf(&mut self, path: &str) -> Result<Vec<NodePartition>, EngineError> {
        let summary = self.load_gguf_model(path)?;
        let topo = self.topology.as_ref().ok_or(EngineError::NotInitialized)?;
        let total_layers = summary.layer_count;
        let weight_bytes = summary.estimated_weight_bytes();
        let model_id = format!("{}:{}", summary.architecture, total_layers);
        let partitions = partition_layers(total_layers, weight_bytes, &topo.nodes)?;
        self.active_partitions = partitions.clone();
        self.active_model_id = Some(model_id);
        Ok(partitions)
    }

    pub fn step_forward(&self, session_id: u64, sequence_nonce: u64, step_index: u32, input_activation: &[u8]) -> TensorFrame {
        // SIMULATION ONLY: echoes the input. Use step_forward_real for GGUF inference.
        let assigned = self.active_partitions
            .iter()
            .find(|p| p.node_id == self.local_node.node_id)
            .map(|p| p.layer_range)
            .unwrap_or(crate::partitioner::LayerRange { start_layer: 0, end_layer: 0, total_layers: 1 });

        TensorFrame {
            packet_type: PacketType::ActivationForward,
            session_id,
            sequence_nonce,
            step_index,
            layer_index: assigned.end_layer as u16,
            hidden_dimension: 8192,
            tensor_payload: input_activation.to_vec(),
        }
    }

    /// Real local GGUF generation through llama-server. The input bytes are
    /// interpreted as a UTF-8 prompt; output bytes are the generated text.
    /// This is NOT layer-slice execution — pipeline-parallel weights still need
    /// a native binding. Honest label: "local prompt execution".
    pub fn step_forward_real(
        &self,
        session_id: u64,
        sequence_nonce: u64,
        step_index: u32,
        input_activation: &[u8],
        backend: &crate::backend::LlamaHttpBackend,
        max_tokens: u32,
    ) -> Result<TensorFrame, crate::backend::BackendError> {
        let generated = backend.forward(input_activation, max_tokens)?;
        Ok(TensorFrame {
            packet_type: PacketType::ActivationResult,
            session_id,
            sequence_nonce,
            step_index,
            layer_index: 0,
            hidden_dimension: 0,
            tensor_payload: generated.content.into_bytes(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discovery::ComputeBackend;
    use std::io::Write;

    fn build_synthetic_gguf_bytes(layer_count: u64) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&crate::gguf::GGUF_MAGIC.to_le_bytes());
        buf.extend_from_slice(&3u32.to_le_bytes()); // version 3
        buf.extend_from_slice(&2u64.to_le_bytes()); // tensor count
        buf.extend_from_slice(&3u64.to_le_bytes()); // metadata KV count

        // general.architecture = "llama"
        let k1 = "general.architecture";
        buf.extend_from_slice(&(k1.len() as u64).to_le_bytes());
        buf.extend_from_slice(k1.as_bytes());
        buf.extend_from_slice(&8u32.to_le_bytes()); // string
        let v1 = "llama";
        buf.extend_from_slice(&(v1.len() as u64).to_le_bytes());
        buf.extend_from_slice(v1.as_bytes());

        // llama.block_count = layer_count (u32)
        let k2 = "llama.block_count";
        buf.extend_from_slice(&(k2.len() as u64).to_le_bytes());
        buf.extend_from_slice(k2.as_bytes());
        buf.extend_from_slice(&4u32.to_le_bytes()); // u32
        buf.extend_from_slice(&(layer_count as u32).to_le_bytes());

        // llama.embedding_length = 4096
        let k3 = "llama.embedding_length";
        buf.extend_from_slice(&(k3.len() as u64).to_le_bytes());
        buf.extend_from_slice(k3.as_bytes());
        buf.extend_from_slice(&4u32.to_le_bytes()); // u32
        buf.extend_from_slice(&4096u32.to_le_bytes());

        // Tensor 1: token_embd.weight (non-layer, F32, type 0)
        let t1_name = "token_embd.weight";
        buf.extend_from_slice(&(t1_name.len() as u64).to_le_bytes());
        buf.extend_from_slice(t1_name.as_bytes());
        buf.extend_from_slice(&2u32.to_le_bytes()); // 2 dims
        buf.extend_from_slice(&4096u64.to_le_bytes());
        buf.extend_from_slice(&32000u64.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes()); // F32
        buf.extend_from_slice(&0u64.to_le_bytes()); // offset

        // Tensor 2: blk.0.attn_q.weight (layer 0, F32)
        let t2_name = "blk.0.attn_q.weight";
        buf.extend_from_slice(&(t2_name.len() as u64).to_le_bytes());
        buf.extend_from_slice(t2_name.as_bytes());
        buf.extend_from_slice(&2u32.to_le_bytes());
        buf.extend_from_slice(&4096u64.to_le_bytes());
        buf.extend_from_slice(&4096u64.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes()); // F32
        buf.extend_from_slice(&((4096 * 32000) as u64).to_le_bytes()); // offset

        buf
    }

    fn write_temp_gguf(tag: &str, bytes: &[u8]) -> std::path::PathBuf {
        let mut path = std::env::temp_dir();
        path.push(format!(
            "dirgha_test_gguf_{}_{}_{}.gguf",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            tag
        ));
        let mut f = std::fs::File::create(&path).expect("create temp gguf");
        f.write_all(bytes).expect("write temp gguf");
        path
    }

    #[test]
    fn test_load_and_partition_gguf_uses_real_layer_count() {
        let nodes = vec![
            ClusterNode {
                node_id: "node_1".into(),
                name: "node-a".into(),
                addr: "192.168.1.10:54125".into(),
                available_memory_bytes: 18 * 1024 * 1024 * 1024,
                backend: ComputeBackend::Metal,
                pubkey_fingerprint: "fp1".into(),
                last_seen_unix_ms: 0,
            },
            ClusterNode {
                node_id: "node_2".into(),
                name: "node-b".into(),
                addr: "192.168.1.11:54125".into(),
                available_memory_bytes: 16 * 1024 * 1024 * 1024,
                backend: ComputeBackend::Cpu,
                pubkey_fingerprint: "fp2".into(),
                last_seen_unix_ms: 0,
            },
        ];

        let gguf_bytes = build_synthetic_gguf_bytes(32);
        let gguf_path = write_temp_gguf("layers32", &gguf_bytes);

        let local_node = ClusterNode {
            node_id: "node_1".into(),
            name: "node-a".into(),
            addr: "192.168.1.10:54125".into(),
            available_memory_bytes: 18 * 1024 * 1024 * 1024,
            backend: ComputeBackend::Metal,
            pubkey_fingerprint: "fp1".into(),
            last_seen_unix_ms: 0,
        };

        let mut engine = ClusterEngine::new_leader("test-cluster", local_node.clone());
        // Override topology nodes with our test nodes
        if let Some(topo) = &mut engine.topology {
            topo.nodes = nodes.clone();
        }

        let partitions = engine
            .load_and_partition_gguf(gguf_path.to_str().unwrap())
            .expect("partition should succeed");

        // Should use real layer count (32) from GGUF, not hardcoded 80
        assert_eq!(partitions.len(), 2);
        assert_eq!(partitions[0].layer_range.total_layers, 32);
        assert_eq!(partitions[0].layer_range.start_layer, 0);
        assert_eq!(partitions[1].layer_range.end_layer, 31);
        assert_eq!(partitions[1].is_last, true);

        let total_assigned: usize = partitions.iter().map(|p| p.layer_range.layer_count()).sum();
        assert_eq!(total_assigned, 32);

        // Model ID should reflect architecture + layer count
        assert_eq!(engine.active_model_id.as_deref(), Some("llama:32"));

        // Cleanup
        let _ = std::fs::remove_file(&gguf_path);
    }

    #[test]
    fn test_load_gguf_model_returns_summary() {
        let gguf_bytes = build_synthetic_gguf_bytes(16);
        let gguf_path = write_temp_gguf("layers16", &gguf_bytes);

        let local_node = ClusterNode {
            node_id: "node_1".into(),
            name: "node-a".into(),
            addr: "192.168.1.10:54125".into(),
            available_memory_bytes: 16 * 1024 * 1024 * 1024,
            backend: ComputeBackend::Cpu,
            pubkey_fingerprint: "fp1".into(),
            last_seen_unix_ms: 0,
        };

        let mut engine = ClusterEngine::new_worker(local_node);
        let summary = engine.load_gguf_model(gguf_path.to_str().unwrap()).expect("load should succeed");

        assert_eq!(summary.version, 3);
        assert_eq!(summary.architecture, "llama");
        assert_eq!(summary.layer_count, 16);
        assert_eq!(summary.embedding_dimension, 4096);
        assert!(summary.estimated_weight_bytes() > 0);

        let _ = std::fs::remove_file(&gguf_path);
    }

    #[test]
    fn test_estimated_weight_bytes_known_types() {
        use crate::gguf::GgufTensorInfo;
        let summary = GgufModelSummary {
            version: 3,
            tensor_count: 2,
            metadata_kv_count: 0,
            architecture: "llama".into(),
            layer_count: 4,
            embedding_dimension: 4096,
            context_length: 8192,
            metadata: Default::default(),
            tensors: vec![
                // 4096 elements * 4 bytes (F32) = 16384
                GgufTensorInfo {
                    name: "t1".into(),
                    dimensions: vec![4096],
                    tensor_type: 0,
                    offset: 0,
                },
                // 4096 elements * 2 bytes (F16) = 8192
                GgufTensorInfo {
                    name: "t2".into(),
                    dimensions: vec![4096],
                    tensor_type: 1,
                    offset: 16384,
                },
            ],
        };
        assert_eq!(summary.estimated_weight_bytes(), 16384 + 8192);
    }
}
