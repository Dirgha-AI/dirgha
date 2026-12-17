//! Safety gate: hard rules, risk classes, actuation modes, credential block.
//! Patterns: Freefall safety gate (MIT) + Winfall Mode allowlists/credential
//! regex (MIT), reimplemented dependency-free (substring matching, no regex).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Risk {
    Read,
    Write,
    Spend,
    Destructive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateDecision {
    Allow,
    Confirm,
    Block,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Action {
    pub kind: String, // click | type | key | script | api | scroll | press ...
    pub text: String,
    pub target: String, // "element" for a11y-element actions, else ""
}

impl Action {
    pub fn new(kind: &str, text: &str) -> Self {
        Self { kind: kind.into(), text: text.into(), target: String::new() }
    }
    pub fn element(kind: &str, id: u32) -> Self {
        Self { kind: kind.into(), text: format!("#{id}"), target: "element".into() }
    }
}

const HARD_BLOCK: &[&str] = &["sudo", "rm -rf", "mkfs", "dd if=", "shutdown", "chmod 777", "> /dev/sd", "> /dev/nvme"];
const CREDENTIAL_WORDS: &[&str] = &[
    "password", "passcode", "otp", "one-time", "2fa code", "verification code", "cvv", "card number",
];
const CONFIRM_WORDS: &[&str] = &[
    "delete", "remove permanently", "send message", "send email", "pay", "purchase", "buy",
    "transfer", "wire", "checkout", "force quit", "empty trash",
];
const SPEND_WORDS: &[&str] = &["pay", "purchase", "buy", "transfer", "wire", "charge", "checkout"];

pub fn is_credential_text(text: &str) -> bool {
    let low = text.to_lowercase();
    CREDENTIAL_WORDS.iter().any(|w| low.contains(w))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActuationMode {
    DryRun,
    Guide,
    Background,
    Drive,
}

const GUIDE_KINDS: &[&str] = &[
    "point", "say", "done", "wait", // guide speech/pointing (never mutate)
    "circle", "arrow", "highlight", "box", "clear", "label", "card", "answer",
    "erase", "pen", "marker", "stroke", "step", "text", "line", "ellipse",
    "inspect", "move", // observation-only
];

pub fn mode_allows(mode: ActuationMode, action: &Action) -> bool {
    match mode {
        ActuationMode::DryRun => true,
        ActuationMode::Guide => GUIDE_KINDS.contains(&action.kind.as_str()),
        ActuationMode::Background => action.target == "element" || GUIDE_KINDS.contains(&action.kind.as_str()),
        ActuationMode::Drive => true,
    }
}

pub fn classify(action: &Action) -> (Risk, GateDecision, String) {
    let low = action.text.to_lowercase();
    for pat in HARD_BLOCK {
        if low.contains(pat) {
            return (Risk::Destructive, GateDecision::Block, format!("hard rule: {pat}"));
        }
    }
    if action.kind == "type" && is_credential_text(&action.text) {
        return (Risk::Destructive, GateDecision::Block, "credential text is never typed by an agent".into());
    }
    if CONFIRM_WORDS.iter().any(|w| low.contains(w)) {
        let risk = if SPEND_WORDS.iter().any(|w| low.contains(w)) { Risk::Spend } else { Risk::Destructive };
        return (risk, GateDecision::Confirm, "destructive/send/spend surface: human confirmation required".into());
    }
    match action.kind.as_str() {
        "type" | "key" | "script" | "api" if !action.text.is_empty() => {
            (Risk::Write, GateDecision::Allow, "state-changing input".into())
        }
        "click" | "press" | "double" | "drag" | "scroll" => {
            (Risk::Write, GateDecision::Allow, "may change state; verifier must re-observe".into())
        }
        _ => (Risk::Read, GateDecision::Allow, "non-mutating observation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_sudo_and_credentials() {
        assert_eq!(classify(&Action::new("script", "sudo apt x")).1, GateDecision::Block);
        assert_eq!(classify(&Action::new("type", "password: hunter2")).1, GateDecision::Block);
    }

    #[test]
    fn confirm_delete_spend() {
        assert_eq!(classify(&Action::new("key", "delete file permanently")).1, GateDecision::Confirm);
        assert_eq!(classify(&Action::new("type", "pay invoice")).0, Risk::Spend);
    }

    #[test]
    fn modes() {
        let click = Action::new("click", "");
        assert!(!mode_allows(ActuationMode::Guide, &click));
        assert!(mode_allows(ActuationMode::Guide, &Action::new("point", "")));
        assert!(!mode_allows(ActuationMode::Background, &click));
        assert!(mode_allows(ActuationMode::Background, &Action::element("press", 2)));
    }
}
