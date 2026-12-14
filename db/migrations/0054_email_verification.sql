-- Migration 0054: e-mail verification for locally registered accounts.
--
-- Purely additive and non-destructive: every existing user keeps working exactly as before because the new
-- flag defaults to FALSE ("no verification pending"). Only accounts created by the password sign-up flow after
-- this change are marked as pending until the owner of the mailbox opens the e-mailed link. Nothing is
-- inferred from an e-mail address: social and Identity links stay explicit and require a verified account.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_unverified BOOLEAN NOT NULL DEFAULT FALSE;

-- Same hashed-at-rest, single-use, short-lived pattern as password_reset_tokens.
CREATE TABLE IF NOT EXISTS email_verification_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS email_verification_tokens_user_idx ON email_verification_tokens (user_id);
