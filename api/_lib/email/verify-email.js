const escapeHtml = (value) => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

/** E-mail address verification. The token travels in the URL fragment, like invitations and recovery links. */
export function buildEmailVerificationEmail({ appUrl, token, locale = 'es', expiresInHours = 24 }) {
  const language = locale === 'en' ? 'en' : 'es';
  const link = `${appUrl}/verify-email#token=${encodeURIComponent(token)}`;
  const safeLink = escapeHtml(link);
  const cta = 'display:inline-block;padding:14px 32px;background-color:#f0ce62;color:#1b1f2f;text-decoration:none;border-radius:10px;font-weight:700;font-size:15px';
  if (language === 'en') {
    return {
      subject: 'Confirm your email for Anclora ShiftImport',
      text: [
        'Hi,',
        '',
        'Confirm this email address to finish setting up your Anclora ShiftImport account.',
        '',
        `Confirm my email: ${link}`,
        '',
        `This link works once and expires in ${expiresInHours} hours.`,
        "If you didn't create this account, you can ignore this email.",
      ].join('\n'),
      html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172033;max-width:520px;margin:auto">
<h1 style="font-size:18px">Anclora ShiftImport</h1>
<p>Hi,</p>
<p>Confirm this email address to finish setting up your Anclora ShiftImport account.</p>
<p style="margin:28px 0"><a href="${safeLink}" style="${cta}">Confirm my email</a></p>
<p>This link works once and expires in ${expiresInHours} hours.</p>
<p style="color:#5b6478;font-size:13px">If you didn't create this account, you can ignore this email.</p>
</div>`,
    };
  }
  return {
    subject: 'Confirma tu correo en Anclora ShiftImport',
    text: [
      'Hola,',
      '',
      'Confirma esta dirección de correo para terminar de configurar tu cuenta de Anclora ShiftImport.',
      '',
      `Confirmar mi correo: ${link}`,
      '',
      `Este enlace funciona una sola vez y caduca en ${expiresInHours} horas.`,
      'Si no has creado esta cuenta, puedes ignorar este correo.',
    ].join('\n'),
    html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172033;max-width:520px;margin:auto">
<h1 style="font-size:18px">Anclora ShiftImport</h1>
<p>Hola,</p>
<p>Confirma esta dirección de correo para terminar de configurar tu cuenta de Anclora ShiftImport.</p>
<p style="margin:28px 0"><a href="${safeLink}" style="${cta}">Confirmar mi correo</a></p>
<p>Este enlace funciona una sola vez y caduca en ${expiresInHours} horas.</p>
<p style="color:#5b6478;font-size:13px">Si no has creado esta cuenta, puedes ignorar este correo.</p>
</div>`,
  };
}
