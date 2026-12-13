import * as oidc from 'openid-client';

let cached = null;
const key = (config) => `${config.issuer}|${config.clientId}`;

/** Discovery is cached per warm instance; a different issuer/client rebuilds it. */
export async function getOidcConfiguration(config) {
  if (cached?.key === key(config)) return cached.configuration;
  const configuration = await oidc.discovery(new URL(config.issuer), config.clientId, config.clientSecret, oidc.ClientSecretBasic(config.clientSecret));
  cached = { key: key(config), configuration };
  return configuration;
}

export function resetOidcConfigurationForTests() {
  cached = null;
}

export async function buildAuthorizationUrl(config, transaction, { forceLogin }) {
  const configuration = await getOidcConfiguration(config);
  return oidc.buildAuthorizationUrl(configuration, {
    redirect_uri: config.redirectUri,
    scope: 'openid email profile',
    code_challenge: await oidc.calculatePKCECodeChallenge(transaction.codeVerifier),
    code_challenge_method: 'S256',
    state: transaction.state,
    nonce: transaction.nonce,
    // Linking must prove control of the Identity account right now, never ride an old SSO session.
    ...(forceLogin ? { prompt: 'login' } : {}),
  });
}

/**
 * Exchanges the code (PKCE, state and nonce are verified by openid-client against the signed ID token)
 * and reads userinfo. The subject must match between both.
 */
export async function exchangeCallback(config, currentUrl, transaction) {
  const configuration = await getOidcConfiguration(config);
  const tokens = await oidc.authorizationCodeGrant(configuration, currentUrl, {
    pkceCodeVerifier: transaction.codeVerifier,
    expectedState: transaction.state,
    expectedNonce: transaction.nonce,
  });
  const claims = tokens.claims();
  if (!claims?.sub || typeof tokens.access_token !== 'string') throw new Error('Identity returned an incomplete token response');
  const userInfo = await oidc.fetchUserInfo(configuration, tokens.access_token, claims.sub);
  if (userInfo.sub !== claims.sub) throw new Error('Identity subject mismatch');
  return { sub: String(claims.sub), email: userInfo.email, email_verified: userInfo.email_verified, name: userInfo.name };
}

export async function buildEndSessionUrl(config) {
  const configuration = await getOidcConfiguration(config);
  return oidc.buildEndSessionUrl(configuration, {
    client_id: config.clientId,
    post_logout_redirect_uri: config.postLogoutRedirectUri,
  }).toString();
}
