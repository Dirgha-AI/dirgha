/**
 * Policy gate. Fail closed, in the Lokahi spirit: the model is untrusted,
 * enforcement lives outside the model's context, and missing evidence never
 * becomes permission.
 *
 * Rules, first match wins:
 *  1. Unknown connection, revoked connection, unknown tool  -> deny
 *  2. Tool not in the connection's allow-list (when set)     -> deny
 *  3. read access                                            -> allow
 *  4. write access                                           -> allow only with human approval
 *  5. spend access                                           -> approval + amount within mandate cap
 */
export function evaluatePolicy({ connection, tool, approved, amount }) {
  if (!connection) return deny('CONNECTION_NOT_FOUND', 'no such connection');
  if (connection.revoked) return deny('CONNECTION_REVOKED', 'connection has been revoked');
  if (!tool) return deny('TOOL_NOT_FOUND', 'no such tool');
  const allowed = connection.allowedTools;
  if (Array.isArray(allowed) && allowed.length > 0 && !allowed.includes(tool.id)) {
    return deny('TOOL_NOT_ALLOWED', 'tool is not on this connection allow-list');
  }
  if (tool.access === 'read') {
    return { decision: 'allow', code: 'READ_ALLOWED', reason: 'read tool on an allowed connection' };
  }
  if (tool.access === 'write') {
    if (approved !== true) {
      return deny('APPROVAL_REQUIRED', 'write tools require explicit human approval');
    }
    return { decision: 'allow', code: 'WRITE_APPROVED', reason: 'human approval recorded' };
  }
  if (tool.access === 'spend') {
    if (approved !== true) {
      return deny('APPROVAL_REQUIRED', 'spend tools require explicit human approval');
    }
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      return deny('AMOUNT_REQUIRED', 'spend tools require a numeric amount');
    }
    const cap = connection.mandate?.maxSingleAmount;
    if (typeof cap === 'number' && amount > cap) {
      return deny('SPEND_LIMIT', `amount ${amount} exceeds mandate cap ${cap}`);
    }
    return { decision: 'allow', code: 'SPEND_APPROVED', reason: 'approval and mandate check passed' };
  }
  return deny('UNKNOWN_ACCESS', `unknown tool access class: ${tool.access}`);
}

function deny(code, reason) {
  return { decision: 'deny', code, reason };
}
