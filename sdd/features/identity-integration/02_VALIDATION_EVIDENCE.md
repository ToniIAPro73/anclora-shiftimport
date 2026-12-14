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

## Segunda ronda (producción, QA)
- Cambio de organización y aislamiento (13/13) con dos organizaciones QA permanentes: «— QA Mirror» y la sintética «— QA Synthetic»
  (creada de la nada, solo cuentas `@anclora.test`; `qa/identity-e2e/ensure-qa-synthetic-org.mjs`). Sin selección no hay organización activa,
  las listas de empleados y miembros no se cruzan, y un no miembro no accede a ninguna por cabecera. Nunca se envió la cabecera de la organización protegida.
- Protección del último método (9/9) con una cuenta realmente sin contraseña (hash restaurado byte a byte): sigue entrando por Identity, desvincular da 409
  `LAST_SIGN_IN_METHOD` y el vínculo permanece.
- Otras apps (sin regresiones observadas): Advisor, e2e multiusuario real contra producción (pasa); Nexus, EnergyScan y ShiftImport sirven su pantalla de acceso de Identity
  con su cliente. **No comprobado:** Impulso (host de API no localizado) y los flujos autenticados de Nexus, EnergyScan e Impulso (sin cuentas QA).

## Código pendiente de despliegue (commit en `development`, sin promocionar ni migrar)
- R6: sin auto-vinculación social por correo; vinculación explícita desde Ajustes (sesión + proveedor); correo verificado para crear organización y vincular;
  migración aditiva `0054_email_verification.sql` (no aplicada).
- Recuperación local por correo con el transporte existente: sin enlaces ni tokens en logs, enlace en fragmento, un solo token vigente, consumo atómico y revocación
  de sesiones. En producción no se emitió nunca un token de recuperación (0), por lo que no hay exposición histórica que invalidar.
- Estos cambios solo tienen validación unitaria (3046 tests) hasta que se apruebe y valide su despliegue.

## No validado / limitaciones
- Recuperación local por correo y verificación de correo: implementadas y con tests, **no desplegadas**; sin validación real todavía.
- Vinculación social real con Google/GitHub: requiere cuentas de proveedor de prueba; no disponibles.
- Cambio de organización por la interfaz: solo se validó por API.

## Hallazgos (sin cambios aplicados salvo indicación)
1. `qa.shiftimport@anclora.test` es ADMIN también de la organización protegida (anterior a estas pruebas). Incumple R4; pendiente de decisión.
2. **Los administradores reales no pueden invitar hoy.** Entre los 4 OWNER/ADMIN no QA, 2 tienen persona activa y **ninguno** un periodo de rol vigente; la invitación exige ambos.
   Causa: la migración 0036 solo generó periodos para las membresías existentes entonces, y ni el onboarding ni las altas posteriores los crean. Sin cambios en datos reales
   (pendiente de autorización). Fixture QA creado (`ensure-qa-actor.mjs`, solo QA Mirror).
3. Reinvitar a quien ya tuvo acceso sin `employeeId` provoca `RESOURCE_CONFLICT` (único organización+usuario).
4. R6 (recuentos agregados, solo lectura): 7 usuarios (5 no QA), 7 con contraseña, 2 sin membresía, 0 con identidades sociales, 0 vínculos Identity tras la limpieza.
5. Datos QA conservados: personas/membresías revocadas de QA A y B en la QA Mirror (aisladas), usuario local de QA A.

## Estado de configuración tras las pruebas
- ShiftImport: `ANCLORA_IDENTITY_MODE=qa` (público `enabled:false`, canal QA `enabled:true`).
- Identity: `SHIFTIMPORT_PUBLIC_SIGNUP_ENABLED=false` (revertido).
- Reversión: `ANCLORA_IDENTITY_MODE=off` + redeploy; no afecta a los accesos originales (verificado).

## Promoción f549b66 y validación con correo real (2026-12-14)
Promovido con atestación de migraciones + `release-promotion`; development/staging/production/main en f549b66 y despliegue de producción Ready. Migración 0054 aplicada previamente.

Validación real contra producción, buzón QA real (alias `…+shiftimport-c@gmail.com`, desechable):
- **Registro y verificación (11/11)**: registro 201 → sesión con `emailVerified=false`; onboarding bloqueado 403 `EMAIL_NOT_VERIFIED`; correo entregado con token en
  fragmento (no en query); token alterado rechazado; verificación 200; reutilización rechazada; tras verificar el onboarding ya no se bloquea por correo; reenvío informa `alreadyVerified`.
- **Recuperación local (8/8)**: respuesta genérica idéntica para cuenta existente e inexistente; correo con token en fragmento; canje 200; reutilización rechazada;
  contraseña anterior rechazada (401); nueva aceptada; sesiones previas revocadas (401/401).
- **Social (5/5)**: endpoint de estado solo con sesión (401 sin ella); intención de vinculación sin sesión redirige a `/login` sin llegar al proveedor (Google y GitHub).
  La vinculación real con Google/GitHub **no** se probó (sin cuentas de proveedor de prueba).
- **Onboarding coherente**: organización creada por la cuenta C → membresía OWNER + persona ACTIVE + periodo OWNER vigente (`source=ACCESS_SYNC`); el nuevo propietario crea una invitación (201) y se revocó (200).
  Organización "QA Onboarding C (temporal)" (solo la cuenta C, correo QA) conservada, aislada de datos reales.
- **Regresión Identity tras el despliegue**: enroll/link/login/logout/isolation/lastmethod/unlink OK. En una ejecución encadenada `link,login,logout,isolation,lastmethod,unlink`
  fallaron 5 comprobaciones de `lastmethod`; ejecutada sola pasa 9/9 y el estado quedó restaurado. Interpretación: interferencia de orden en la suite (sesión Identity compartida entre fases), no regresión del producto; sin confirmar la causa exacta.
- No verificado: ausencia de tokens/enlaces en los logs de producción (revisión de logs no realizada en esta pasada; el código no los registra y hay tests), Impulso y flujos autenticados de Nexus/EnergyScan/Impulso.
- Los administradores reales NO se han tocado; la regularización sigue solo como propuesta (03_ADMIN_REGULARIZATION_PROPOSAL.md).
