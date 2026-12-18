# Dirgha Email List — Privacy & Consent

**Audience**: anyone who subscribes to Dirgha updates through the marketing site
**Scope**: the control-plane lead capture list (double opt-in)

## What we store

For each `(email, source)` signup we keep one row in the control-plane `leads` table:

| Data | Purpose |
|---|---|
| `email` | The address that asked for updates (normalised to lowercase). |
| `source` | Which marketing surface or form the signup came from. |
| `interests` | The chosen topics: security advisories, major releases, contributor calls, roadmap/pilot, partnerships. |
| `status` | `pending` (awaiting confirmation), `confirmed`, or `unsubscribed`. |
| `confirm_token_hash` | SHA-256 of the confirmation/manage token. The plaintext token is never stored; it exists only in the two links in the confirmation email. |
| `token_expires_at` | Expiry of the pending confirmation link (14 days after the latest signup). |
| `created_at`, `confirmed_at`, `unsubscribed_at` | Timestamps for signup, confirmation and unsubscription. |
| `confirmation`, `confirmation_reason` | Whether the confirmation email was sent, skipped or failed, and a bounded failure reason. |

We never store the plaintext token, and we never return it from the API. Email
delivery is handled by Resend; the provider receives the address and the message
contents needed to deliver that one email.

## Lawful basis

- **Consent** (GDPR Art. 6(1)(a)): a new signup is `pending` and receives no
  marketing email until the address holder clicks the confirmation link
  (double opt-in). The confirmation email itself is the requested opt-in
  message.
- **Suppression / legitimate interest** (Art. 6(1)(f)): an unsubscribed row is
  kept only as evidence that the address must not be mailed again. It is not
  used for any other purpose.

## Retention

- Pending rows that never confirm are not mailed. After the 14-day token
  expires the confirmation link stops working; the row remains until erased or
  cleaned up by an operator.
- Confirmed rows are kept while the subscription is active and until the person
  unsubscribes or asks for erasure.
- Unsubscribed rows are kept as suppression evidence and are erased on request
  or by the operator retention policy.

## How to erase

- **Self-service (unsubscribe)**: use the manage link in any confirmation or
  update email (`${DIRGHA_WEB_BASE_URL}/subscribe/manage?token=...`), or call
  `POST /api/v1/leads/unsubscribe` with the token. This immediately sets the
  status to `unsubscribed` and stops all future email.
- **Full erasure**: ask us at `hello@dirgha.ai` with the address you signed up
  with, or have an operator delete the row directly:

  ```sql
  DELETE FROM leads WHERE email = 'ada@example.com';
  ```

  Deleting the row removes the email, interests and consent history. It is
  irreversible; if the person writes again they start a fresh double opt-in.
