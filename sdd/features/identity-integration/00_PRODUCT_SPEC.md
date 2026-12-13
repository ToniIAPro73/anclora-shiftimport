# Integración de ShiftImport con Anclora Identity (patrón A, D-2026-0067)

Estado: **implementada en código, inactiva** (`ANCLORA_IDENTITY_MODE=off`). Nada de esto cambia el acceso actual hasta activarla.

## Reparto de responsabilidades
- **Identity**: autenticación personal (OIDC code + PKCE S256, `state`, `nonce`), correo verificado, recuperación de contraseña.
- **ShiftImport**: organizaciones, usuarios locales, empleados, memberships, roles, permisos, invitaciones y onboarding. Sin cambios.
- Nexus no interviene. Un login de Identity **no concede acceso a ninguna organización**.

## Reglas de seguridad
1. **Nunca se vincula por coincidencia de correo**, aunque esté verificado. Una cuenta local existente solo se alcanza (a) por un enlace ya creado, o (b) por vinculación explícita del propietario autenticado, que además re-autentica en Identity (`prompt=login`).
2. Se exige `email_verified === true`, `sub` idéntico en ID token y userinfo, `state`, `nonce` y PKCE; la transacción vive en una cookie `HttpOnly`, `SameSite=Lax`, acotada a `/api/auth/identity` y de 10 minutos; se borra en cada desenlace (sin reutilización).
3. `link-start` y `unlink` exigen sesión + `Origin` del propio sitio.
4. No se puede desvincular si no queda otro método de acceso (contraseña o Google/GitHub).
5. Solo las sesiones abiertas con Identity cierran también la sesión central (cookie marca `anclora_shiftimport_identity_sso`); el resto cierra solo la local.
6. Si Identity cae, o el modo pasa a `off`, el acceso original (contraseña, Google/GitHub) no depende de ella; el cierre de sesión local nunca espera a Identity.

## Interruptor de activación progresiva (variables de entorno, relectura por petición)
| Variable | Valores | Efecto |
| --- | --- | --- |
| `ANCLORA_IDENTITY_MODE` | `off` (def.) / `qa` / `on` | `off`: todas las rutas responden 404 y la UI no muestra nada. `qa`: solo correos de la lista; botón visible con `?identity=qa`. `on`: todos los correos verificados |
| `ANCLORA_IDENTITY_QA_ALLOWLIST` | correos separados por comas | quién puede entrar/vincular en modo `qa` |
| `ANCLORA_IDENTITY_JIT_USERS` | `true`/`false` (def. `false`) | permite crear usuario local sin membership al entrar con Identity sin cuenta previa. **No amplía la admisión**: sin esto un Identity sin cuenta recibe "no tienes cuenta" |
| `ANCLORA_IDENTITY_ISSUER_URL`, `_CLIENT_ID` (def. `anclora-shiftimport`), `_CLIENT_SECRET`, `_REDIRECT_URI`, `_POST_LOGOUT_REDIRECT_URI` | | configuración OIDC; incompleta ⇒ integración deshabilitada (cierra en falso) |

URLs de producción: callback `https://shiftimport.anclora.com/api/auth/identity/callback`, post-logout `https://shiftimport.anclora.com/login`.

## Esquema (migración 0053, aditiva)
`identity_links(user_id, issuer, subject, email, created_at)` con únicos `(issuer, subject)` y `(user_id, issuer)`. No toca ninguna tabla, fila, id, membership ni rol existentes. Aplicar en producción requiere autorización explícita (todas las ramas comparten la rama Neon `main`).

## Riesgos de la auditoría
- **R4** (principal QA con membership fuera del espejo): `assertQaOrganization` ahora llama a `assertQaPrincipalsConfined`; cualquier membership de un `@anclora.test` fuera del espejo bloquea toda escritura QA. Con tests.
- **R6** (registro abierto + auto-vinculación OAuth por correo): **cerrado para Identity** (nunca se vincula por correo). Para los métodos existentes (`register`, Google/GitHub) es **diagnóstico y propuesta, sin cambios**, porque endurecerlos puede bloquear a usuarios reales:
  - `register.js` crea usuario y sesión sin verificar correo.
  - `oauth/identity.js` enlaza un login Google/GitHub verificado a un usuario local existente con el mismo correo; una cuenta local registrada sin verificar por un tercero podría ser ocupada así.
  - Propuesta (a decidir con Toni, tras una consulta de solo lectura que cuente usuarios con contraseña y sin memberships ni identidades sociales): exigir verificación de correo para cuentas nuevas y, solo para el auto-enlace social, ignorar cuentas locales sin verificar y sin actividad.
