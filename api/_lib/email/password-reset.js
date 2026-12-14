const escapeHtml = (value) => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

/**
 * Password-recovery e-mail. The token lives in the URL fragment so browsers, proxies, referrers and
 * analytics never receive it as an HTTP request target (same rule as invitations). The message never
 * reveals whether the account has other sign-in methods, roles or organizations.
 */
export function buildPasswordResetEmail({ appUrl, token, locale = 'es', expiresInMinutes = 30 }) {
  const language = locale === 'en' ? 'en' : 'es';
  const link = `${appUrl}/reset-password#token=${encodeURIComponent(token)}`;
  const safeLink = escapeHtml(link);
  const cta = 'display:inline-block;padding:14px 32px;background-color:#f0ce62;color:#1b1f2f;text-decoration:none;border-radius:10px;font-weight:700;font-size:15px';
  if (language === 'en') {
    return {
      subject: 'Reset your Anclora ShiftImport password',
      text: [
        'Hi,',
        '',
        'We received a request to reset the password of your Anclora ShiftImport account.',
        '',
        `Choose a new password: ${link}`,
        '',
        `This link works once and expires in ${expiresInMinutes} minutes.`,
        "If you didn't ask for this, you can ignore this email: your password will not change.",
      ].join('\n'),
      html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172033;max-width:520px;margin:auto">
<h1 style="font-size:18px">Anclora ShiftImport</h1>
<p>Hi,</p>
<p>We received a request to reset the password of your Anclora ShiftImport account.</p>
<p style="margin:28px 0"><a href="${safeLink}" style="${cta}">Choose a new password</a></p>
<p>This link works once and expires in ${expiresInMinutes} minutes.</p>
<p style="color:#5b6478;font-size:13px">If you didn't ask for this, you can ignore this email: your password will not change.</p>
</div>`,
    };
  }
  return {
    subject: 'Restablece tu contraseña de Anclora ShiftImport',
    text: [
      'Hola,',
      '',
      'Hemos recibido una solicitud para restablecer la contraseña de tu cuenta de Anclora ShiftImport.',
      '',
      `Elige una contraseña nueva: ${link}`,
      '',
      `Este enlace funciona una sola vez y caduca en ${expiresInMinutes} minutos.`,
      'Si no lo has solicitado, puedes ignorar este correo: tu contraseña no cambiará.',
    ].join('\n'),
    html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172033;max-width:520px;margin:auto">
<h1 style="font-size:18px">Anclora ShiftImport</h1>
<p>Hola,</p>
<p>Hemos recibido una solicitud para restablecer la contraseña de tu cuenta de Anclora ShiftImport.</p>
<p style="margin:28px 0"><a href="${safeLink}" style="${cta}">Elegir una contraseña nueva</a></p>
<p>Este enlace funciona una sola vez y caduca en ${expiresInMinutes} minutos.</p>
<p style="color:#5b6478;font-size:13px">Si no lo has solicitado, puedes ignorar este correo: tu contraseña no cambiará.</p>
</div>`,
  };
}
