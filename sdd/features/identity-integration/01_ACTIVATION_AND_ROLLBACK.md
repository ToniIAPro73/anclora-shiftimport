# Activación controlada y reversión

## Orden
1. Identity desplegado con el cliente `anclora-shiftimport` (inerte hasta tener secreto) — hecho.
2. **(autorización)** Aplicar `0053_identity_links.sql` con `npm run db:migrate` (preflight: `npm run db:migrate:status`).
3. **(autorización)** Generar el secreto del cliente (`openssl rand -hex 32`), guardarlo en los proyectos Vercel de Identity (`SHIFTIMPORT_CLIENT_SECRET`, `SHIFTIMPORT_REDIRECT_URIS`, `SHIFTIMPORT_POST_LOGOUT_REDIRECT_URIS`, y `SHIFTIMPORT_PUBLIC_SIGNUP_ENABLED=true` solo mientras se prueba el registro) y de ShiftImport (`ANCLORA_IDENTITY_*`), con `ANCLORA_IDENTITY_MODE=qa` y la lista de correos QA.
4. Desplegar ShiftImport y validar con las identidades QA (matriz de pruebas).
5. Solo tras la confirmación de Toni: `ANCLORA_IDENTITY_MODE=on`.

## Reversión (sin despliegue de código)
- `ANCLORA_IDENTITY_MODE=off` en ShiftImport: rutas 404, botón oculto, sección de Ajustes oculta, sesiones por contraseña/Google/GitHub intactas. Las sesiones abiertas con Identity siguen siendo sesiones locales válidas.
- Los enlaces creados permanecen inertes en `identity_links`; borrarlos no afecta a los usuarios.
- Retirar el cliente de Identity: quitar `SHIFTIMPORT_CLIENT_SECRET` y redeploy.
