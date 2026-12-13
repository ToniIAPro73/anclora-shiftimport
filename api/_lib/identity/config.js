/**
 * Anclora Identity (OIDC) integration switches. Everything defaults to OFF and the
 * server re-reads them on every request, so the integration can be activated in
 * stages and switched off without a deployment and without touching the original
 * authentication methods.
 *
 *   ANCLORA_IDENTITY_MODE = off | qa | on
 *     off  (default) every Identity route answers 404; the UI shows nothing.
 *     qa   only e-mails in ANCLORA_IDENTITY_QA_ALLOWLIST may sign in or link.
 *     on   every verified Identity account may sign in (if already linked) or link.
 *   ANCLORA_IDENTITY_JIT_USERS = true|false  (default false)
 *     When true an Identity account with no local user and no link may create a
 *     passwordless local user with NO membership. It never grants access to any
 *     organization: invitations and onboarding stay in ShiftImport.
 */
const DEFAULT_CLIENT_ID = 'anclora-shiftimport';
export const IDENTITY_MODES = ['off', 'qa', 'on'];

const clean = (value) => String(value ?? '').trim();
const isOn = (value) => clean(value).toLowerCase() === 'true';

export function readIdentityMode(env = process.env) {
  const mode = clean(env.ANCLORA_IDENTITY_MODE).toLowerCase();
  return IDENTITY_MODES.includes(mode) ? mode : 'off';
}

/**
 * Returns null when the integration is off or not completely configured. A mode other than
 * `off` with missing settings is a deployment bug: it fails closed (disabled) and is logged
 * by the caller, never half-working.
 */
export function readIdentityConfig(env = process.env) {
  const mode = readIdentityMode(env);
  if (mode === 'off') return null;
  const issuer = clean(env.ANCLORA_IDENTITY_ISSUER_URL).replace(/\/+$/, '');
  const clientSecret = clean(env.ANCLORA_IDENTITY_CLIENT_SECRET);
  const redirectUri = clean(env.ANCLORA_IDENTITY_REDIRECT_URI);
  const postLogoutRedirectUri = clean(env.ANCLORA_IDENTITY_POST_LOGOUT_REDIRECT_URI);
  if (!issuer || !clientSecret || !redirectUri || !postLogoutRedirectUri) return null;
  return {
    mode,
    issuer,
    clientId: clean(env.ANCLORA_IDENTITY_CLIENT_ID) || DEFAULT_CLIENT_ID,
    clientSecret,
    redirectUri,
    postLogoutRedirectUri,
    jitUsers: isOn(env.ANCLORA_IDENTITY_JIT_USERS),
    qaAllowlist: new Set(
      clean(env.ANCLORA_IDENTITY_QA_ALLOWLIST).toLowerCase().split(',').map((entry) => entry.trim()).filter(Boolean),
    ),
  };
}

/** Whether this e-mail may use the Identity integration in the current mode. */
export function isEmailEnabled(config, email) {
  if (!config) return false;
  if (config.mode === 'on') return true;
  return config.qaAllowlist.has(clean(email).toLowerCase());
}

/**
 * Whether the login button is offered. `qa` mode is only offered to people who open the
 * login page with `?identity=qa`, so real users never see an unfinished option.
 */
export function isIdentityOffered(config, channel) {
  if (!config) return false;
  return config.mode === 'on' || (config.mode === 'qa' && channel === 'qa');
}
