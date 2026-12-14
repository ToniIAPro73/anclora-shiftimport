async function findUserByOAuthIdentity(sql, provider, providerAccountId) {
  const rows = await sql`
    SELECT u.id, u.email, u.display_name, u.account_status
    FROM oauth_identities oi
    JOIN users u ON u.id = oi.user_id
    WHERE oi.provider = ${provider} AND oi.provider_account_id = ${providerAccountId}
  `;
  const user = rows[0] ?? null;
  if (user && user.account_status !== 'ACTIVE') {
    const error = new Error('Account is not available');
    error.code = 'ACCOUNT_NOT_ACTIVE';
    throw error;
  }
  return user;
}

async function linkOAuthIdentity(sql, userId, identity) {
  await sql`
    INSERT INTO oauth_identities (user_id, provider, provider_account_id, email)
    VALUES (${userId}, ${identity.provider}, ${identity.providerAccountId}, ${identity.email})
  `;
}

function oauthError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Resolves a verified external OAuth identity to a local user:
 * 1. Identity already linked -> return the linked user.
 * 2. No identity, but a local account already uses the same email -> REFUSE. A matching e-mail is never proof
 *    that both accounts belong to the same person (a local account may have been registered by someone else),
 *    so the user must sign in with the original method and link the provider explicitly from Settings, which
 *    proves control of both accounts (see linkExternalIdentityToUser).
 * 3. Neither -> register a new passwordless user (the provider already verified the e-mail) and link it.
 *
 * The caller is responsible for creating the session afterwards.
 */
export async function loginWithExternalIdentity(sql, identity) {
  const email = identity.email.toLowerCase();

  const linkedUser = await findUserByOAuthIdentity(sql, identity.provider, identity.providerAccountId);
  if (linkedUser) {
    return linkedUser;
  }

  const existingRows = await sql`SELECT id, email, display_name, account_status FROM users WHERE lower(email) = ${email}`;
  const existingUser = existingRows[0];
  if (existingUser) {
    if (existingUser.account_status !== 'ACTIVE') {
      const error = new Error('Account is not available');
      error.code = 'ACCOUNT_NOT_ACTIVE';
      throw error;
    }
    throw oauthError('ACCOUNT_EXISTS_NOT_LINKED', 'A local account already uses this email; link the provider from Settings');
  }

  const newUserRows = await sql`
    INSERT INTO users (email, password_hash, display_name)
    VALUES (${email}, NULL, ${identity.displayName})
    RETURNING id, email, display_name
  `;
  const newUser = newUserRows[0];
  await linkOAuthIdentity(sql, newUser.id, { ...identity, email });
  return newUser;
}

/**
 * Explicit link of a verified external identity to the CURRENT signed-in local account. The caller has proven
 * control of the local account (live session) and of the provider account (fresh OAuth round trip). A provider
 * account can belong to one local user only, and a local user links at most one account per provider.
 */
export async function linkExternalIdentityToUser(sql, userId, identity) {
  const owner = await sql`
    SELECT user_id FROM oauth_identities WHERE provider = ${identity.provider} AND provider_account_id = ${identity.providerAccountId}
  `;
  if (owner.length > 0) {
    throw oauthError(owner[0].user_id === userId ? 'IDENTITY_ALREADY_LINKED_TO_YOU' : 'IDENTITY_LINKED_TO_ANOTHER_ACCOUNT', 'Identity already linked');
  }
  const mine = await sql`SELECT 1 FROM oauth_identities WHERE user_id = ${userId} AND provider = ${identity.provider}`;
  if (mine.length > 0) {
    throw oauthError('PROVIDER_ALREADY_LINKED', 'This account already has a linked provider account');
  }
  await linkOAuthIdentity(sql, userId, { ...identity, email: identity.email.toLowerCase() });
}

export async function listSocialProviders(sql, userId) {
  const rows = await sql`SELECT provider, email FROM oauth_identities WHERE user_id = ${userId} ORDER BY provider`;
  return rows.map((row) => ({ provider: row.provider, email: row.email }));
}

/**
 * A provider may be unlinked only while another sign-in method that does not depend on a feature switch remains:
 * a password or a different social provider. (The Anclora Identity link deliberately does not count: it can be
 * switched off without notice and must never be the only way in.)
 */
export async function unlinkExternalIdentity(sql, userId, provider) {
  const rows = await sql`
    SELECT (u.password_hash IS NOT NULL) AS has_password,
           (SELECT count(*)::int FROM oauth_identities o WHERE o.user_id = u.id AND o.provider <> ${provider}) AS other_social,
           (SELECT count(*)::int FROM oauth_identities o WHERE o.user_id = u.id AND o.provider = ${provider}) AS linked
      FROM users u WHERE u.id = ${userId}
  `;
  const state = rows[0];
  if (!state || state.linked === 0) throw oauthError('NOT_LINKED', 'This provider is not linked');
  if (!state.has_password && state.other_social === 0) {
    throw oauthError('LAST_SIGN_IN_METHOD', 'Keep at least one way to sign in');
  }
  await sql`DELETE FROM oauth_identities WHERE user_id = ${userId} AND provider = ${provider}`;
}
