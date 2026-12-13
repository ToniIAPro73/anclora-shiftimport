-- Migration 0053: explicit links between a local ShiftImport user and an
-- Anclora Identity subject.
--
-- Purely additive: no existing table, row, id, membership or role is touched.
-- A link is created only by an authenticated local user who also proves control
-- of the Identity account (OIDC with prompt=login); it is never inferred from a
-- matching e-mail. Deleting a user removes its links (same rule as
-- oauth_identities); deleting a link never affects the user.
CREATE TABLE IF NOT EXISTS identity_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT identity_links_subject_not_blank CHECK (char_length(btrim(subject)) > 0)
);

-- One Identity subject belongs to exactly one local user ...
CREATE UNIQUE INDEX IF NOT EXISTS identity_links_issuer_subject_idx ON identity_links (issuer, subject);
-- ... and one local user links at most one subject per issuer.
CREATE UNIQUE INDEX IF NOT EXISTS identity_links_user_issuer_idx ON identity_links (user_id, issuer);
