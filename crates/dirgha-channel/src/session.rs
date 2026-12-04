//! Session establishment on top of the authenticated channel.
//!
//! The Noise `XX` handshake proves *who* the peer is. It does not, on its own, say *which
//! conversation* this is, and it does not stop a caller from submitting the same signed action
//! twice — a retry loop, a bug in an orchestrator, or a relay that replays a recorded action frame
//! into a fresh session all look identical to a host that only checks signatures.
//!
//! So each connection opens with one `Session` frame in each direction, inside the Noise session,
//! carrying a fresh 16-byte id and the sender's channel fingerprint. Both ids are then admitted
//! through a [`ReplayGuard`], which refuses:
//!
//! 1. a session id this host has already admitted for that peer,
//! 2. an action id it has already accepted in this session.
//!
//! The guard is bounded in both directions, so it is a fixed amount of memory per peer rather than
//! a log that grows with uptime. It is *not* the authoritative record of what ran — the receipt
//! ledger is — it is the cheap in-memory check in front of execution.

use crate::{ChannelError, Frame, FrameKind};
use std::collections::VecDeque;

/// Schema tag for a serialised [`SessionHello`].
pub const SESSION_SCHEMA: &str = "dirgha.channel.session/v1";
/// A session id is 16 bytes of OS randomness, hex-encoded.
pub const SESSION_ID_HEX: usize = 32;
/// How many peer session ids one guard remembers. A connection that reuses an id from further back
/// than this is not caught here; it is caught by the handshake's fresh keys and by the ledger.
pub const MAX_TRACKED_SESSIONS: usize = 64;
/// How many action ids one session remembers.
pub const MAX_TRACKED_ACTIONS: usize = 1024;

/// Which side of the channel sent a session frame. The role is inside the Noise session, so the
/// relay cannot see whether a slot is carrying a host or an orchestrator once the handshake lands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChannelRole {
    Host,
    Orchestrator,
}

impl ChannelRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Host => "host",
            Self::Orchestrator => "orchestrator",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "host" => Some(Self::Host),
            "orchestrator" => Some(Self::Orchestrator),
            _ => None,
        }
    }

    /// The role this side is *not*.
    pub fn peer(self) -> Self {
        match self {
            Self::Host => Self::Orchestrator,
            Self::Orchestrator => Self::Host,
        }
    }
}

/// A per-connection identifier contributed by one side. Two independent ids are exchanged, so
/// neither side alone decides the session's name.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct SessionId(String);

impl SessionId {
    pub fn generate() -> Result<Self, ChannelError> {
        let mut bytes = [0u8; 16];
        dirgha_core::fill_os_random_bytes(&mut bytes)
            .map_err(|e| ChannelError::Session(format!("no OS entropy for a session id: {e}")))?;
        Ok(Self(hex::encode(bytes)))
    }

    pub fn from_hex(text: &str) -> Result<Self, ChannelError> {
        let normalized = text.trim().to_ascii_lowercase();
        if normalized.len() != SESSION_ID_HEX || !normalized.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(ChannelError::Session(format!(
                "a session id is {SESSION_ID_HEX} hex characters, got {}",
                normalized.len()
            )));
        }
        Ok(Self(normalized))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// The one frame each side sends to open a session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionHello {
    pub session_id: String,
    pub role: String,
    pub channel_fingerprint: String,
}

impl SessionHello {
    pub fn new(role: ChannelRole, session_id: &SessionId, channel_fingerprint: &str) -> Self {
        Self {
            session_id: session_id.as_str().to_string(),
            role: role.as_str().to_string(),
            channel_fingerprint: crate::normalize_fingerprint(channel_fingerprint),
        }
    }

    pub fn frame(&self) -> Frame {
        Frame::json(
            FrameKind::Session,
            &serde_json::json!({
                "schema": SESSION_SCHEMA,
                "session_id": self.session_id,
                "role": self.role,
                "channel_fingerprint": self.channel_fingerprint,
            }),
        )
    }

    pub fn from_frame(frame: &Frame) -> Result<Self, ChannelError> {
        if frame.kind != FrameKind::Session {
            return Err(ChannelError::Session(format!(
                "expected a {} frame, got {}",
                FrameKind::Session.label(),
                frame.kind.label()
            )));
        }
        let value: serde_json::Value = serde_json::from_slice(&frame.body)
            .map_err(|e| ChannelError::Session(format!("session hello is not json: {e}")))?;
        let field = |name: &str| -> Result<String, ChannelError> {
            value
                .get(name)
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .ok_or_else(|| ChannelError::Session(format!("session hello is missing '{name}'")))
        };
        if field("schema")? != SESSION_SCHEMA {
            return Err(ChannelError::Session("session hello carries an unknown schema".to_string()));
        }
        let hello = Self {
            session_id: field("session_id")?,
            role: field("role")?,
            channel_fingerprint: field("channel_fingerprint")?,
        };
        // Validate eagerly so a malformed id is refused here rather than at the guard.
        SessionId::from_hex(&hello.session_id)?;
        ChannelRole::parse(&hello.role)
            .ok_or_else(|| ChannelError::Session(format!("unknown session role '{}'", hello.role)))?;
        Ok(hello)
    }

    pub fn id(&self) -> Result<SessionId, ChannelError> {
        SessionId::from_hex(&self.session_id)
    }

    pub fn role(&self) -> Result<ChannelRole, ChannelError> {
        ChannelRole::parse(&self.role)
            .ok_or_else(|| ChannelError::Session(format!("unknown session role '{}'", self.role)))
    }

    pub fn fingerprint(&self) -> String {
        crate::normalize_fingerprint(&self.channel_fingerprint)
    }
}

/// The per-peer memory that makes a session id and an action id single-use.
#[derive(Clone, Debug)]
pub struct ReplayGuard {
    peer: String,
    sessions: VecDeque<String>,
    actions: VecDeque<String>,
    session: Option<String>,
}

impl ReplayGuard {
    pub fn new(peer_fingerprint: &str) -> Self {
        Self {
            peer: crate::normalize_fingerprint(peer_fingerprint),
            sessions: VecDeque::new(),
            actions: VecDeque::new(),
            session: None,
        }
    }

    /// The peer this guard was built for. A guard moved to a different peer must be rebuilt; the
    /// state it holds is that peer's.
    pub fn peer(&self) -> &str {
        &self.peer
    }

    /// The session this guard is currently admitting actions for, if a session was opened.
    pub fn session(&self) -> Option<&str> {
        self.session.as_deref()
    }

    /// Admit the peer's session id. A repeat — the same id seen twice for this peer — is refused.
    pub fn admit_session(&mut self, session_id: &str) -> Result<(), ChannelError> {
        let id = SessionId::from_hex(session_id)?.as_str().to_string();
        if self.sessions.iter().any(|seen| seen == &id) {
            return Err(ChannelError::Replay(format!(
                "peer {} replayed session id {id}; a session id is single-use",
                self.peer
            )));
        }
        push_bounded(&mut self.sessions, id.clone(), MAX_TRACKED_SESSIONS);
        self.session = Some(id);
        Ok(())
    }

    /// Admit one action id inside the current session.
    pub fn admit_action(&mut self, action_id: &str) -> Result<(), ChannelError> {
        if self.session.is_none() {
            return Err(ChannelError::Session(
                "an action arrived before the peer opened a session".to_string(),
            ));
        }
        let id = action_id.trim().to_string();
        if id.is_empty() {
            return Err(ChannelError::Session("action id is empty".to_string()));
        }
        if self.actions.iter().any(|seen| seen == &id) {
            return Err(ChannelError::Replay(format!(
                "action {id} was already admitted in this session; refusing a replay"
            )));
        }
        push_bounded(&mut self.actions, id, MAX_TRACKED_ACTIONS);
        Ok(())
    }

    /// Forget the current session's action ids. The session history stays: a reconnect must not
    /// make an old session id reusable.
    pub fn end_session(&mut self) {
        self.session = None;
        self.actions.clear();
    }

    pub fn tracked_sessions(&self) -> usize {
        self.sessions.len()
    }

    pub fn tracked_actions(&self) -> usize {
        self.actions.len()
    }
}

fn push_bounded(queue: &mut VecDeque<String>, value: String, cap: usize) {
    queue.push_back(value);
    while queue.len() > cap {
        queue.pop_front();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_id_is_32_hex_characters_and_round_trips() {
        let id = SessionId::generate().unwrap();
        assert_eq!(id.as_str().len(), SESSION_ID_HEX);
        assert!(id.as_str().bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(SessionId::from_hex(id.as_str()).unwrap(), id);
        assert_ne!(id, SessionId::generate().unwrap());
        assert!(SessionId::from_hex("nope").is_err());
        assert!(SessionId::from_hex(&"a".repeat(31)).is_err());
    }

    #[test]
    fn a_session_hello_round_trips_through_a_frame() {
        let id = SessionId::generate().unwrap();
        let hello = SessionHello::new(ChannelRole::Host, &id, "ABCD-1234-ABCD-1234");
        let frame = hello.frame();
        assert_eq!(frame.kind, FrameKind::Session);

        let parsed = SessionHello::from_frame(&frame).unwrap();
        assert_eq!(parsed.id().unwrap(), id);
        assert_eq!(parsed.role().unwrap(), ChannelRole::Host);
        assert_eq!(parsed.fingerprint(), "abcd1234abcd1234");
        assert_eq!(ChannelRole::Host.peer(), ChannelRole::Orchestrator);

        let mut wrong = frame.clone();
        wrong.kind = FrameKind::Action;
        assert!(SessionHello::from_frame(&wrong).is_err());
        assert!(SessionHello::from_frame(&Frame::json(FrameKind::Session, &serde_json::json!({}))).is_err());
    }

    #[test]
    fn a_session_id_is_single_use_and_an_action_id_is_single_use_within_it() {
        let mut guard = ReplayGuard::new("abcd-1234-abcd-1234");
        let first = SessionId::generate().unwrap();
        let second = SessionId::generate().unwrap();

        // Nothing may be admitted before the peer opens a session.
        assert!(guard.admit_action("a1").is_err());

        guard.admit_session(first.as_str()).unwrap();
        assert_eq!(guard.session(), Some(first.as_str()));
        assert!(guard.admit_action("a1").is_ok());
        let replay = guard.admit_action("a1").unwrap_err();
        assert!(matches!(replay, ChannelError::Replay(_)), "{replay:?}");
        assert!(guard.admit_action("a2").is_ok());

        // The same session id on a later connection is a replay, not a new session.
        guard.end_session();
        let replay = guard.admit_session(first.as_str()).unwrap_err();
        assert!(matches!(replay, ChannelError::Replay(_)), "{replay:?}");
        guard.admit_session(second.as_str()).unwrap();
        // Action ids are per-session, so a fresh session may reuse one.
        assert!(guard.admit_action("a1").is_ok());
    }

    #[test]
    fn the_guards_memory_is_bounded_in_both_directions() {
        let mut guard = ReplayGuard::new("abc");
        for index in 0..(MAX_TRACKED_SESSIONS + 8) {
            let id = SessionId::from_hex(&format!("{:032x}", index + 1)).unwrap();
            guard.admit_session(id.as_str()).unwrap();
            guard.end_session();
        }
        assert_eq!(guard.tracked_sessions(), MAX_TRACKED_SESSIONS);

        let id = SessionId::generate().unwrap();
        guard.admit_session(id.as_str()).unwrap();
        for index in 0..(MAX_TRACKED_ACTIONS + 8) {
            guard.admit_action(&format!("action-{index}")).unwrap();
        }
        assert_eq!(guard.tracked_actions(), MAX_TRACKED_ACTIONS);
    }
}
