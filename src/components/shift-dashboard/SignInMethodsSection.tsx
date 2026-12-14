import { useCallback, useEffect, useState } from 'react';
import { ApiError, getSocialState, resendEmailVerification, SocialState, unlinkSocial } from '../../lib/session';
import { useI18n } from '../../lib/use-i18n';

const PROVIDER_LABEL = { google: 'Google', github: 'GitHub' } as const;

/**
 * Sign-in methods of the signed-in account: e-mail confirmation status and explicit Google / GitHub links.
 * Linking sends the user through the provider while the live session proves the local account, so control of
 * both accounts is demonstrated; nothing is ever linked because two e-mail addresses happen to match.
 */
export const SignInMethodsSection = () => {
  const { t } = useI18n();
  const [state, setState] = useState<SocialState | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => setState(await getSocialState()), []);

  useEffect(() => {
    void refresh();
    const result = new URLSearchParams(window.location.search).get('social');
    if (!result) return;
    if (result.endsWith('_linked')) setMessage(t('settings.accessLinkedOk'));
    else if (result.endsWith('_identity_already_linked_to_you')) setMessage(t('settings.accessAlreadyYours'));
    else if (result.endsWith('_identity_linked_to_another_account')) setError(t('settings.accessOtherAccount'));
    else if (result.endsWith('_provider_already_linked')) setError(t('settings.accessProviderTaken'));
    else if (result === 'email_not_verified') setError(t('settings.accessNeedsVerifiedEmail'));
    else setError(t('settings.accessFailed'));
    window.history.replaceState({}, '', window.location.pathname);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!state) return null;
  const available = state.providers.filter((p) => p.available || p.linked);
  if (state.emailVerified && available.length === 0) return null;

  const resend = async () => {
    setBusy(true);
    setError('');
    try {
      await resendEmailVerification();
      setMessage(t('settings.emailResent'));
    } catch {
      setError(t('settings.accessFailed'));
    } finally {
      setBusy(false);
    }
  };

  const unlink = async (provider: 'google' | 'github') => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await unlinkSocial(provider);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'LAST_SIGN_IN_METHOD' ? t('settings.accessLastMethod') : t('settings.accessFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="signin-methods-title" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)' }}>
      {!state.emailVerified && (
        <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)' }}>
          <strong>{t('settings.emailPendingTitle')}</strong>
          <p style={{ margin: 0, fontSize: '0.75rem', color: 'var(--text-subtle)' }}>{t('settings.emailPendingDesc')}</p>
          <div>
            <button className="btn-secondary" type="button" onClick={resend} disabled={busy}>{t('settings.emailResend')}</button>
          </div>
        </div>
      )}
      {available.length > 0 && (
        <>
          <strong id="signin-methods-title">{t('settings.accessTitle')}</strong>
          <p style={{ margin: 0, fontSize: '0.75rem', color: 'var(--text-subtle)' }}>{t('settings.accessDesc')}</p>
          {available.map((p) => (
            <div key={p.provider} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--space-sm)' }}>
              <span style={{ fontSize: '0.85rem' }}>
                {PROVIDER_LABEL[p.provider]} · {p.linked ? t('settings.accessLinked') : t('settings.accessNotLinked')}
              </span>
              {p.linked ? (
                <button className="btn-secondary" type="button" onClick={() => unlink(p.provider)} disabled={busy}>{t('settings.accessUnlinkAction')}</button>
              ) : state.emailVerified ? (
                <a className="btn-gold" href={`/api/auth/oauth/${p.provider}/start?intent=link`}>{t('settings.accessLinkAction')}</a>
              ) : (
                <button className="btn-gold" type="button" disabled title={t('settings.accessNeedsVerifiedEmail')}>{t('settings.accessLinkAction')}</button>
              )}
            </div>
          ))}
        </>
      )}
      {message && <p role="status" style={{ margin: 0, fontSize: '0.75rem' }}>{message}</p>}
      {error && <p role="alert" style={{ margin: 0, fontSize: '0.75rem', color: 'var(--danger)' }}>{error}</p>}
    </section>
  );
};
