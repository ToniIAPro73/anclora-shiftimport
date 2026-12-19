import { FormEvent, useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { StatusFlag } from './StatusFlag';
import { getIdentityStatus, login, register, SessionInfo } from '../lib/session';
import { useI18n } from '../lib/use-i18n';
import { navigate } from '../lib/route';
import { PasswordInput } from './ui/PasswordInput';
import { ThemeToggle } from './ui/ThemeToggle';
import { LanguageToggle } from './ui/LanguageToggle';

interface AuthScreenProps {
  onAuthenticated: (session: SessionInfo) => void;
  /** Guest mode: local-first flow without an account. */
  onContinueAsGuest: () => void;
  onClose?: () => void;
  /** Preselect the register card, e.g. when routed via /signup. Defaults to login. */
  initialMode?: 'login' | 'register';
}

/**
 * Contractual login screen (ANCLORA_AUTH_LOGIN_SCREEN_CONTRACT v1.4.0).
 * Full-screen card: logo → divider → app name → email → password → primary
 * CTA → forgot → no-account box → social → legal. Register mode is a toggle
 * of the same card. Social buttons are plain links to the OAuth start
 * routes (full-page navigation, PKCE handled server-side).
 */
export const AuthScreen = ({ onAuthenticated, onContinueAsGuest, onClose, initialMode = 'login' }: AuthScreenProps) => {
  const { t } = useI18n();
  const [mode, setMode] = useState<'login' | 'register'>(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [identityEnabled, setIdentityEnabled] = useState(false);
  // Incidents of the Identity path are shown as a contextual flag next to its button (never as a block in the form).
  const [identityNotice, setIdentityNotice] = useState('');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oauthResult = params.get('oauth');
    if (oauthResult && /_not_linked$/.test(oauthResult)) {
      setError(t('auth.socialNotLinked'));
      window.history.replaceState({}, '', window.location.pathname);
    } else if (oauthResult && /_(cancelled|invalid_state|error)$/.test(oauthResult)) {
      setError(t('auth.failed'));
      window.history.replaceState({}, '', window.location.pathname);
    }
    // Session-conflict handoff from the invitation-accept screen: the email
    // is prefilled, the password never is — the user must authenticate fresh.
    // Anclora Identity: `?identity=qa` opens the staged QA channel; any other value is an error code from the callback.
    const identityParam = params.get('identity');
    if (identityParam && identityParam !== 'qa') {
      const known = ['not_linked', 'no_local_account', 'not_enabled', 'email_unverified', 'cancelled', 'invalid_state', 'account_unavailable'];
      const key = ({
        not_linked: 'auth.identityNotLinked', no_local_account: 'auth.identityNoLocalAccount', not_enabled: 'auth.identityNotEnabled',
        email_unverified: 'auth.identityEmailUnverified', cancelled: 'auth.identityCancelled', invalid_state: 'auth.identityInvalidState',
        account_unavailable: 'auth.identityAccountUnavailable',
      } as Record<string, string>)[identityParam];
      setIdentityNotice(known.includes(identityParam) && key ? t(key) : t('auth.identityGeneric'));
      window.history.replaceState({}, '', window.location.pathname);
    }
    void getIdentityStatus(identityParam === 'qa' ? 'qa' : null).then(setIdentityEnabled);
    const emailHint = params.get('email');
    if (emailHint) {
      setEmail(emailHint);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    setNotice('');

    if (mode === 'register' && password !== confirmPassword) {
      setError(t('auth.passwordMismatch'));
      return;
    }

    setBusy(true);
    try {
      const session = mode === 'login'
        ? await login(email, password)
        : await register(email, password, displayName);
      onAuthenticated(session);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('auth.failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-screen">
      <div className="auth-blob auth-blob-a" aria-hidden="true" />
      <div className="auth-blob auth-blob-b" aria-hidden="true" />
      {/* ANCLORA_AUTH_LOGIN_SCREEN_CONTRACT: exactly two compact icon controls, theme and language. */}
      <div className="auth-prefs">
        <LanguageToggle />
        <ThemeToggle />
      </div>

      <div className="auth-card">
        {onClose && (
          <button type="button" className="theme-toggle auth-close" onClick={onClose} aria-label={t('auth.closeAria')}>
            <X size={18} />
          </button>
        )}

        <div className="auth-logo">
          <img src="/brand/anclora-shiftimport.webp" alt="" aria-hidden="true" />
        </div>
        <div className="auth-divider" aria-hidden="true" />
        <p className="auth-app-name">Anclora ShiftImport</p>

        <form onSubmit={handleSubmit} className="auth-form">
          {mode === 'register' && (
            <label className="auth-field" htmlFor="auth-name">
              <span>{t('auth.nameLabel')}</span>
              <input
                id="auth-name"
                className="modal-input"
                type="text"
                autoComplete="name"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </label>
          )}

          <label className="auth-field" htmlFor="auth-email">
            <span>{t('auth.email')}</span>
            <input
              id="auth-email"
              className="modal-input"
              type="email"
              required
              aria-required="true"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>

          <label className="auth-field" htmlFor="auth-password">
            <span>{t('auth.password')}</span>
            <PasswordInput
              id="auth-password"
              required
              minLength={8}
              aria-required="true"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              showLabel={t('auth.showPassword')}
              hideLabel={t('auth.hidePassword')}
            />
          </label>

          {mode === 'register' && (
            <label className="auth-field" htmlFor="auth-password-confirm">
              <span>{t('auth.confirmPassword')}</span>
              <input
                id="auth-password-confirm"
                className="modal-input"
                type="password"
                required
                minLength={8}
                aria-required="true"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
              />
            </label>
          )}

          {error && (
            <p role="alert" aria-live="polite" aria-atomic="true" className="auth-error">{error}</p>
          )}
          {notice && <p className="auth-notice">{notice}</p>}

          <button type="submit" className="auth-submit" disabled={busy} aria-busy={busy}>
            {busy
              ? t('auth.signingIn')
              : mode === 'login' ? t('auth.signIn') : t('auth.signUp')}
          </button>

          {mode === 'login' && (
            <button
              type="button"
              className="auth-link"
              onClick={() => navigate('/forgot-password')}
            >
              {t('auth.forgotPassword')}
            </button>
          )}
        </form>

        <div className="auth-noaccount">
          {mode === 'login' ? (
            <>
              <span>{t('auth.noAccount')}</span>
              <button type="button" className="auth-link" onClick={() => { setMode('register'); setError(''); setNotice(''); }}>
                {t('auth.signUp')}
              </button>
            </>
          ) : (
            <button type="button" className="auth-link" onClick={() => { setMode('login'); setError(''); setNotice(''); }}>
              {t('auth.switchToLogin')}
            </button>
          )}
        </div>

        <div className="auth-social-separator">
          <span>{t('auth.socialAccess')}</span>
        </div>
        {(identityEnabled || identityNotice) && (
          <div className="ac-status-flag-anchor auth-identity-anchor">
            <a className="auth-social auth-identity" href="/api/auth/identity/start">{t('auth.identityContinue')}</a>
            {identityNotice && <StatusFlag testId="identity-flag" title={t('auth.identityNoticeTitle')} message={identityNotice} />}
          </div>
        )}
        {identityEnabled && (
          <p className="auth-identity-recover">
            <a className="auth-link" href="https://anclora-identity.anclora.com/password/recover?client_id=anclora-shiftimport">{t('auth.identityRecover')}</a>
          </p>
        )}
        <div className="auth-social-row">
          <a className="auth-social" href="/api/auth/oauth/google/start">Google</a>
          <a className="auth-social" href="/api/auth/oauth/github/start">GitHub</a>
        </div>

        <p className="auth-legal">
          {t('auth.legalPrefix')}{' '}
          <a href="/terms">{t('auth.terms')}</a> · <a href="/privacy">{t('auth.privacy')}</a>
        </p>

        <button type="button" className="auth-link auth-guest" onClick={onContinueAsGuest}>
          {t('auth.guestContinue')}
        </button>
      </div>
    </div>
  );
};
