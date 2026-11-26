//! Dirgha Sovereign P2P Distributed Inference Cluster Engine.
//!
//! Provides discovery, signed frame transport, partitioning, and an HTTP backend adapter.
//! End-to-end pipeline-parallel inference remains experimental and is not production-supported.

pub mod authz;
pub mod backend;
pub mod discovery;
pub mod engine;
pub mod gguf;
pub mod partitioner;
pub mod ring;
pub mod transport;

pub use authz::{resolve_peer_role, OidcIdentity, RbacOperation, RbacRole, RoleBinding};
pub use backend::{BackendError, Generation, LlamaHttpBackend};
pub use discovery::{
    ClusterAuth, ClusterNode, ClusterTopology, ComputeBackend, DiscoveryAnnouncement,
    DiscoveryError, DiscoveryService, DISCOVERY_PORT,
};
pub use engine::{ClusterEngine, ClusterRole, ClusterStatus};
pub use gguf::{GgufError, GgufMetadataValue, GgufModelSummary, GgufReader, GgufTensorInfo, GGUF_MAGIC};
pub use partitioner::{partition_layers, LayerRange, NodePartition};
pub use ring::{forward_chunk, handshake_payload, open_outbound, serve_once, verify_handshake};
pub use transport::{
    connect, recv_frame, send_frame, PacketType, TensorFrame, TransportError, TcpAcceptor,
    DIRGHA_MAGIC, HEADER_SIZE, MAX_PAYLOAD_BYTES, PROTOCOL_VERSION,
};
