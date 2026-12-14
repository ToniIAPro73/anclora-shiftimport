import { useCallback, useEffect, useState } from 'react';
import { ApiError, getIdentityLinkState, IdentityLinkState, startIdentityLink, unlinkIdentity } from '../../lib/session';
import { useI18n } from '../../lib/use-i18n';

/**
 * Explicit link between the signed-in local account and an Anclora Identity account. Renders nothing while
 * the server-side integration is off or not enabled for this user. Linking sends the user through Identity
 * with a forced re-authentication, so control of both accounts is proven; it never merges accounts or
 * changes organizations, roles or data.
 */
export const IdentityLinkSection = () => {
  const { t } = useI18n();
  const [state, setState] = useState<IdentityLinkState | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => setState(await getIdentityLinkState()), []);

  useEffect(() => {
    void refresh();
    const result = new URLSearchParams(window.location.search).get('identity');
    if (!result) return;
    if (result === 'linked') setMessage(t('settings.identityLinkedOk'));
    else if (result === 'already_linked') setError(t('settings.identityAlreadyLinked'));
    else setError(t('settings.identityLinkFailed'));
    window.history.replaceState({}, '', window.location.pathname);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!state || !state.available) return null;

  const link = async () => {
    setBusy(true);
    setError('');
    try {
      window.location.assign(await startIdentityLink());
    } catch {
      setError(t('settings.identityLinkFailed'));
      setBusy(false);
    }
  };

  const unlink = async () => {
    setBusy(true);
    setError('');
    try {
      await unlinkIdentity();
      setMessage('');
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'LAST_SIGN_IN_METHOD' ? t('settings.identityUnlinkBlocked') : t('settings.identityLinkFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="identity-link-title" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)' }}>
      <strong id="identity-link-title">{t('settings.identityTitle')}</strong>
      <p style={{ margin: 0, fontSize: '0.75rem', color: 'var(--text-subtle)' }}>{t('settings.identityDesc')}</p>
      <p style={{ margin: 0, fontSize: '0.8rem' }}>
        {state.linked ? `${t('settings.identityLinked')} ${state.identityEmail ?? ''}` : t('settings.identityNotLinkedYet')}
      </p>
      <div>
        {state.linked ? (
          <button className="btn-secondary" type="button" onClick={unlink} disabled={busy || !state.canUnlink} title={state.canUnlink ? undefined : t('settings.identityUnlinkBlocked')}>
            {busy ? t('settings.identityBusy') : t('settings.identityUnlinkAction')}
          </button>
        ) : (
          <button className="btn-gold" type="button" onClick={link} disabled={busy}>
            {busy ? t('settings.identityBusy') : t('settings.identityLinkAction')}
          </button>
        )}
      </div>
      {!state.linked && state.registerUrl && (
        <p style={{ margin: 0, fontSize: '0.75rem', color: 'var(--text-subtle)' }}>
          {t('settings.identityNoAccountYet')}{' '}
          <a className="settings-link" href={state.registerUrl} target="_blank" rel="noopener noreferrer">{t('settings.identityCreateAccount')}</a>
        </p>
      )}
      {state.linked && !state.canUnlink && <p style={{ margin: 0, fontSize: '0.7rem', color: 'var(--text-subtle)' }}>{t('settings.identityUnlinkBlocked')}</p>}
      {message && <p role="status" style={{ margin: 0, fontSize: '0.75rem' }}>{message}</p>}
      {error && <p role="alert" style={{ margin: 0, fontSize: '0.75rem', color: 'var(--danger)' }}>{error}</p>}
    </section>
  );
};
