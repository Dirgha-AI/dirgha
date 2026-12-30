//! Shared policy-decision contract (`dirgha.policy-decision/v1`).
//!
//! Phase 2 slice 1 of the Rust runtime conversion
//! (`docs/architecture/POLICY-DECISION-CONTRACT.md`): one input shape and one
//! decision shape shared by `lokahi-gate` and the Python permission engine
//! (`app_server/_upstream/core/harness/permissions.py`).
//!
//! `lokahi-gate` evaluates the content and S2 rules it owns over the request's
//! derived `target`; the Python engine evaluates the permission policy
//! (sensitive paths, read-only preset, rules, mode defaults). The decision this
//! module emits is **advisory-only** in this slice: `advisory` is always
//! `true`, and a caller must record it rather than enforce it. A later slice
//! flips that flag only after the parity corpus shows the gate is ready to
//! deny.

use crate::{evaluate_proposal_with_context, ActionProposal, GateContext, GateVerdict, ToolPolicy};
use dirgha_core::SafetyClass;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Schema identifier of a policy-decision request.
pub const POLICY_DECISION_REQUEST_SCHEMA: &str = "dirgha.policy-decision.request/v1";
/// Schema identifier of a policy decision.
pub const POLICY_DECISION_SCHEMA: &str = "dirgha.policy-decision/v1";
/// Engine name carried on decisions produced by this crate.
pub const POLICY_DECISION_ENGINE: &str = "lokahi-gate";

/// Three-valued policy effect shared by both engines.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyEffect {
    Allow,
    Ask,
    Deny,
}

impl PolicyEffect {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Ask => "ask",
            Self::Deny => "deny",
        }
    }
}

/// Permission mode carried by the request (mirrors the Python `PermissionMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PolicyMode {
    #[default]
    Default,
    Plan,
    FullAuto,
}

/// Action of one explicit permission rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyRuleAction {
    Allow,
    Ask,
    Deny,
}

/// Which settings file a permission rule came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PolicyRuleSource {
    #[default]
    User,
    Project,
}

/// Approval policy carried by the request (mirrors `ApprovalPolicy`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PolicyApprovalPolicy {
    #[default]
    OnRequest,
    Never,
}

/// One ordered `(permission, pattern) -> action` rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyRule {
    pub permission: String,
    pub pattern: String,
    pub action: PolicyRuleAction,
    #[serde(default)]
    pub source: PolicyRuleSource,
}

fn default_true() -> bool {
    true
}

fn default_safety_class() -> SafetyClass {
    SafetyClass::S1Simulation
}

/// Shared input contract: one tool call plus the policy configuration both
/// engines evaluate it under.
///
/// `target` is the security-relevant string derived from the call (shell
/// command, first path-like argument, or canonical `key=value` summary — the
/// same string the Python engine's rules match against). `lokahi-gate` scans
/// it as the gate payload. Unknown fields are rejected so a misspelled flag
/// cannot silently fall back to a default.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyDecisionRequest {
    pub schema: String,
    pub tool: String,
    pub arguments: serde_json::Map<String, Value>,
    pub target: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub mode: PolicyMode,
    #[serde(default)]
    pub rules: Vec<PolicyRule>,
    #[serde(default)]
    pub read_only_tools: Vec<String>,
    #[serde(default)]
    pub approval_policy: PolicyApprovalPolicy,
    #[serde(default = "default_true")]
    pub protect_sensitive_paths: bool,
    #[serde(default)]
    pub enforce_read_only: bool,
    #[serde(default)]
    pub bypass_origin_approval: bool,
    #[serde(default = "default_true")]
    pub protect_hook_configs: bool,
    #[serde(default = "default_safety_class")]
    pub safety_class: SafetyClass,
    #[serde(default)]
    pub read_only: Option<bool>,
    #[serde(default)]
    pub approval_mode: Option<String>,
}

/// Shared decision contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PolicyDecision {
    pub schema: String,
    pub effect: PolicyEffect,
    pub reason: String,
    pub rule_id: String,
    pub engine: String,
    pub advisory: bool,
}

/// Why a request could not be evaluated. Every variant fails closed: the CLI
/// exits 2 and writes nothing to stdout.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum PolicyDecisionError {
    #[error("invalid policy-decision request JSON: {0}")]
    InvalidJson(String),
    #[error("unsupported schema {0:?}; expected \"dirgha.policy-decision.request/v1\"")]
    UnsupportedSchema(String),
    #[error("tool must be a non-empty string")]
    EmptyTool,
    #[error("rule permission must be a non-empty string")]
    EmptyRulePermission,
}

/// Parse a request from JSON and evaluate it.
pub fn evaluate_policy_decision_json(raw: &str) -> Result<PolicyDecision, PolicyDecisionError> {
    let request: PolicyDecisionRequest = serde_json::from_str(raw)
        .map_err(|error| PolicyDecisionError::InvalidJson(error.to_string()))?;
    evaluate_policy_decision(&request)
}

/// Evaluate the `lokahi-gate` content and S2 rules for one contract request.
///
/// An `Allow` verdict maps to `allow`, an `Ask` verdict maps to `ask` (human
/// approval required, never an automatic permit), and every denial (`Deny`,
/// `DenyTimeout`, `DissentFreeze`) maps to `deny`. The returned decision is
/// advisory-only (`advisory: true`).
///
/// This slice owns content and S2 rules only: tool-identity policy (RULE-19
/// default-deny and the ask class) is enforced by the gate's own
/// `evaluate_proposal` surfaces, while the shared contract leaves permission
/// policy to the Python engine. The context therefore uses
/// `ToolPolicy::allow_all()`; an empty tool is already rejected with
/// `PolicyDecisionError::EmptyTool`.
pub fn evaluate_policy_decision(
    request: &PolicyDecisionRequest,
) -> Result<PolicyDecision, PolicyDecisionError> {
    if request.schema != POLICY_DECISION_REQUEST_SCHEMA {
        return Err(PolicyDecisionError::UnsupportedSchema(request.schema.clone()));
    }
    if request.tool.trim().is_empty() {
        return Err(PolicyDecisionError::EmptyTool);
    }
    if request
        .rules
        .iter()
        .any(|rule| rule.permission.trim().is_empty())
    {
        return Err(PolicyDecisionError::EmptyRulePermission);
    }
    let proposal = ActionProposal {
        tool_name: request.tool.clone(),
        payload: request.target.clone(),
        safety_class: request.safety_class,
        human_signature_verified: false,
        approval_wait_ms: 0,
        approval_signature_hex: None,
        approver_public_key_hex: None,
        approval_issued_at_unix_ms: None,
        approval_nonce: None,
        joint_velocity_rad_s: None,
        max_joint_velocity_limit: None,
    };
    let context = GateContext::without_clock(Vec::new()).with_tool_policy(ToolPolicy::allow_all());
    let verdict = evaluate_proposal_with_context(&proposal, &context);
    Ok(decision_from_verdict(&verdict))
}

fn decision_from_verdict(verdict: &GateVerdict) -> PolicyDecision {
    let (effect, rule_id, reason) = match verdict {
        GateVerdict::Allow { rule_checked } => (
            PolicyEffect::Allow,
            rule_checked.clone(),
            format!("{rule_checked}: gate rules passed"),
        ),
        GateVerdict::Ask { rule_id, reason } => {
            (PolicyEffect::Ask, rule_id.clone(), reason.clone())
        }
        GateVerdict::Deny { rule_id, reason } => {
            (PolicyEffect::Deny, rule_id.clone(), reason.clone())
        }
        GateVerdict::DenyTimeout { rule_id, waited_ms } => (
            PolicyEffect::Deny,
            rule_id.clone(),
            format!("approval timed out after {waited_ms} ms"),
        ),
        GateVerdict::DissentFreeze {
            dissenting_verifiers,
        } => (
            PolicyEffect::Deny,
            "SWARM-DISSENT-FREEZE".into(),
            format!("{dissenting_verifiers} verifier(s) dissented"),
        ),
    };
    PolicyDecision {
        schema: POLICY_DECISION_SCHEMA.into(),
        effect,
        reason,
        rule_id,
        engine: POLICY_DECISION_ENGINE.into(),
        advisory: true,
    }
}
