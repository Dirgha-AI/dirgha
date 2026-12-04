use crate::ChannelError;

/// The largest frame body the channel will assemble, matching the action server's body cap.
pub const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

/// What a frame carries. The kind travels inside the Noise session, so the relay cannot see it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FrameKind {
    /// The host's opening frame: its `Host` object and the capabilities it advertises.
    Hello = 1,
    /// A signed action envelope, exactly the bytes the loopback path accepts.
    Action = 2,
    /// The observation for an executed action, or the refusal that replaced it.
    Observation = 3,
    /// A refusal from either side: `{"code": ..., "detail": ...}`.
    Error = 4,
    /// The opening frame of a session: a fresh session id and the sender's channel fingerprint.
    Session = 5,
}

impl FrameKind {
    pub fn as_u8(self) -> u8 {
        self as u8
    }

    pub fn from_u8(byte: u8) -> Option<Self> {
        match byte {
            1 => Some(Self::Hello),
            2 => Some(Self::Action),
            3 => Some(Self::Observation),
            4 => Some(Self::Error),
            5 => Some(Self::Session),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Hello => "hello",
            Self::Action => "action",
            Self::Observation => "observation",
            Self::Error => "error",
            Self::Session => "session",
        }
    }
}

/// One logical message. Split across as many Noise messages as its size needs — a Noise message
/// carries at most 65 535 bytes and observations are not small.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Frame {
    pub kind: FrameKind,
    pub body: Vec<u8>,
}

impl Frame {
    pub fn new(kind: FrameKind, body: impl Into<Vec<u8>>) -> Self {
        Self { kind, body: body.into() }
    }

    pub fn json(kind: FrameKind, value: &serde_json::Value) -> Self {
        Self::new(kind, value.to_string())
    }

    /// A refusal carrying a stable code and a human-readable detail.
    pub fn error(code: &str, detail: &str) -> Self {
        Self::json(
            FrameKind::Error,
            &serde_json::json!({ "code": code, "detail": detail }),
        )
    }

    pub fn body_str(&self) -> String {
        String::from_utf8_lossy(&self.body).to_string()
    }

    /// The error code of a refusal frame, if it is one.
    pub fn error_code(&self) -> Option<String> {
        if self.kind != FrameKind::Error {
            return None;
        }
        let value: serde_json::Value = serde_json::from_slice(&self.body).ok()?;
        value.get("code").and_then(|c| c.as_str()).map(str::to_string)
    }

    pub fn decode(plain: &[u8]) -> Result<Self, ChannelError> {
        let (&kind, body) = plain
            .split_first()
            .ok_or_else(|| ChannelError::Frame("empty frame".to_string()))?;
        let kind = FrameKind::from_u8(kind)
            .ok_or_else(|| ChannelError::Frame(format!("unknown frame kind {kind}")))?;
        Ok(Self { kind, body: body.to_vec() })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_round_trips_and_an_unknown_kind_is_refused() {
        let frame = Frame::new(FrameKind::Action, b"{\"verb\":\"run\"}".to_vec());
        let mut plain = vec![frame.kind.as_u8()];
        plain.extend_from_slice(&frame.body);
        assert_eq!(Frame::decode(&plain).unwrap(), frame);

        assert!(Frame::decode(&[]).is_err());
        assert!(Frame::decode(&[9u8, 1, 2]).is_err());
    }

    #[test]
    fn a_refusal_frame_names_its_code() {
        let frame = Frame::error("UNPAIRED", "no pairing record");
        assert_eq!(frame.error_code().as_deref(), Some("UNPAIRED"));
        assert!(frame.body_str().contains("no pairing record"));
    }
}
