# Evidencia de validación real — ShiftImport ↔ Anclora Identity (canal QA)

Entorno: producción (`shiftimport.anclora.com`, `anclora-identity.anclora.com`), `ANCLORA_IDENTITY_MODE=qa`.
Actores: dos cuentas QA de Identity (buzón real), el usuario QA local `qa.shiftimport@anclora.test` y la organización
«ShiftImport — QA Mirror». Nunca se actuó sobre la organización real protegida. Sin secretos ni enlaces en este documento.
Suite: `qa/identity-e2e/identity-validation.mjs` (fases `enroll,deny,link,login,logout,isolation,recover,invite,revoked,unlink`).

## Validado (comprobado de verdad)
- Alta en Identity con correo de verificación real (2 cuentas).
- Cuenta Identity sin cuenta local: rechazo con aviso claro y sin sesión.
- Vinculación explícita con reautenticación forzada; mismo id, membresías y rol; origen cruzado rechazado.
- Login por Identity abre la misma cuenta local; repetición del callback rechazada.
- Logout: cierre central real de la sesión SSO; logout con contraseña no toca Identity.
- Nunca se vincula por correo (`not_linked`), sin sesión ni acceso a organización, ni forzando la cabecera de la org protegida.
- Recuperación de contraseña en Identity: enlace real, enlace repetido rechazado, contraseña antigua invalidada, credencial restaurada.
- Invitación real por correo → aceptación (usuario nuevo), repetición rechazada, sesión acotada a la QA Mirror con rol invitado,
  EMPLOYEE sin poder invitar, organización protegida inaccesible, revocación efectiva al instante en sesión abierta,
  nuevo login tras revocar sin organización, invitación revocada no aceptable.
- Desvinculación con contraseña restante; la cuenta local sigue operativa.
- Continuidad: con `ANCLORA_IDENTITY_MODE=off` el inicio/callback dan 404 y login, sesión y logout por contraseña siguen intactos; vuelta a `qa` verificada.

## No validado / limitaciones
- Recuperación **local** de ShiftImport: el endpoint no envía correo (solo registra el enlace); no se probó por correo.
- Cambio de organización con un mismo usuario en dos organizaciones QA: no hay segunda organización QA aislada; solo se probó el rechazo de organizaciones ajenas.
- Protección de «último método» al desvincular un usuario sin contraseña: cubierta por tests unitarios, no en producción.
- No regresión en otras apps: solo se comprobó el descubrimiento compartido de Identity (PKCE S256) y los tests del registro de clientes; no se ejecutaron sus flujos en navegador.

## Hallazgos (sin cambios aplicados salvo indicación)
1. `qa.shiftimport@anclora.test` es ADMIN también de la organización protegida (anterior a estas pruebas). Incumple R4; pendiente de decisión.
2. En toda la base solo existe 1 fila en `person_role_periods`; la invitación exige periodo de rol vigente del remitente. Fixture QA creado
   (`qa/identity-e2e/ensure-qa-actor.mjs`, solo QA Mirror, persona activa + periodo ADMIN `QA_FIXTURE`).
3. Reinvitar a quien ya tuvo acceso sin `employeeId` provoca `RESOURCE_CONFLICT` (único organización+usuario).
4. R6 (recuentos agregados, solo lectura): 7 usuarios (5 no QA), 7 con contraseña, 2 sin membresía, 0 con identidades sociales, 0 vínculos Identity tras la limpieza.
5. Datos QA conservados: personas/membresías revocadas de QA A y B en la QA Mirror (aisladas), usuario local de QA A.

## Estado de configuración tras las pruebas
- ShiftImport: `ANCLORA_IDENTITY_MODE=qa` (público `enabled:false`, canal QA `enabled:true`).
- Identity: `SHIFTIMPORT_PUBLIC_SIGNUP_ENABLED=false` (revertido).
- Reversión: `ANCLORA_IDENTITY_MODE=off` + redeploy; no afecta a los accesos originales (verificado).
