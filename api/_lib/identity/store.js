/** Data access for identity_links. Raw SQL, parameterised, no organization data involved. */

export async function findLinkBySubject(sql, issuer, subject) {
  const rows = await sql`
    SELECT l.user_id, u.account_status
      FROM identity_links l JOIN users u ON u.id = l.user_id
     WHERE l.issuer = ${issuer} AND l.subject = ${subject}
  `;
  return rows[0] ?? null;
}

export async function findLinkForUser(sql, issuer, userId) {
  const rows = await sql`SELECT subject, email, created_at FROM identity_links WHERE issuer = ${issuer} AND user_id = ${userId}`;
  return rows[0] ?? null;
}

export async function findLocalUserByEmail(sql, email) {
  const rows = await sql`SELECT id, account_status FROM users WHERE lower(email) = ${String(email).toLowerCase()}`;
  return rows[0] ?? null;
}

export async function findUserById(sql, userId) {
  const rows = await sql`SELECT id, email, display_name, account_status FROM users WHERE id = ${userId}`;
  return rows[0] ?? null;
}

export async function insertLink(sql, { userId, issuer, subject, email }) {
  await sql`
    INSERT INTO identity_links (user_id, issuer, subject, email)
    VALUES (${userId}, ${issuer}, ${subject}, ${String(email).toLowerCase()})
    ON CONFLICT (user_id, issuer) DO NOTHING
  `;
}

export async function createPasswordlessUser(sql, { email, displayName }) {
  const rows = await sql`
    INSERT INTO users (email, password_hash, display_name)
    VALUES (${String(email).toLowerCase()}, NULL, ${displayName})
    RETURNING id, email, display_name, account_status
  `;
  return rows[0];
}

/** A user may unlink only while another way to sign in remains: a password or a social identity. */
export async function hasAlternativeSignIn(sql, userId) {
  const rows = await sql`
    SELECT (u.password_hash IS NOT NULL) AS has_password,
           EXISTS (SELECT 1 FROM oauth_identities o WHERE o.user_id = u.id) AS has_social
      FROM users u WHERE u.id = ${userId}
  `;
  return Boolean(rows[0]?.has_password || rows[0]?.has_social);
}

export async function deleteLinkForUser(sql, issuer, userId) {
  const rows = await sql`DELETE FROM identity_links WHERE issuer = ${issuer} AND user_id = ${userId} RETURNING id`;
  return rows.length > 0;
}
