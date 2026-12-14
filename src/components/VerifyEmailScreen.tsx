import { useEffect, useRef, useState } from 'react';
import { verifyEmail } from '../lib/session';
import { useI18n } from '../lib/use-i18n';
import { navigate } from '../lib/route';
import { consumeInvitationToken } from '../lib/invitation-link';

/**
 * Lands from the e-mailed confirmation link. The token travels in the URL fragment and is removed from the
 * address bar immediately; the link works once and is redeemed here by anyone holding it.
 */
export const VerifyEmailScreen = () => {
  const { t } = useI18n();
  const [status, setStatus] = useState<'working' | 'success' | 'invalid'>('working');
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = consumeInvitationToken();
    if (!token) {
      setStatus('invalid');
      return;
    }
    verifyEmail(token).then(() => setStatus('success'), () => setStatus('invalid'));
  }, []);

  return (
    <div className="auth-screen">
      <div className="auth-blob auth-blob-a" aria-hidden="true" />
      <div className="auth-blob auth-blob-b" aria-hidden="true" />
      <div className="auth-card">
        <div className="auth-logo">
          <img src="/brand/anclora-shiftimport.webp" alt="" aria-hidden="true" />
        </div>
        <div className="auth-divider" aria-hidden="true" />
        <p className="auth-app-name">{t('verifyEmail.title')}</p>
        {status === 'working' && <p role="status">{t('verifyEmail.working')}</p>}
        {status === 'success' && (
          <>
            <p className="auth-notice" role="status">{t('verifyEmail.success')}</p>
            <button type="button" className="auth-link auth-guest" onClick={() => navigate('/app')}>{t('verifyEmail.goToApp')}</button>
          </>
        )}
        {status === 'invalid' && (
          <>
            <p className="auth-error" role="alert">{t('verifyEmail.invalid')}</p>
            <button type="button" className="auth-link auth-guest" onClick={() => navigate('/login')}>{t('verifyEmail.goToLogin')}</button>
          </>
        )}
      </div>
    </div>
  );
};
