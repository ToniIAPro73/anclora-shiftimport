# AGENTS.md — Anclora ShiftImport

## Resumen del repositorio
- Plataforma dual: Producto Premium B2C (modo invitado y plan Personal local-first en `localStorage`) y suite multi-tenant B2B/B2B2E (gestión operativa de turnos por organización, área y empleado con backend Neon).
- App Vite + React + TypeScript. Persistencia dual: local-first en `localStorage` (invitado/personal) y PostgreSQL multi-tenant remota vía Vercel Functions (con sesión).
- Flujo vinculante: importar cuadrante (Safe Import) → previsualizar/editar → calendario / planificar → publicar → acuse / solicitudes.
- Derivado comercial de `anclora-groundsync` (historia Git preservada). GroundSync sigue operativo y NO se modifica desde este repo.
- Adopción AOS: `.anclora/AOS_ADOPTION.md` (fuente canónica del estado de adopción local).

## Estructura relevante
- `src/App.tsx`: estado principal, navegación por mes, modales y persistencia.
- `src/components/shift-dashboard/`: UI del calendario, métricas e importación.
- `src/lib/types.ts`: tipos `Shift` y derivados.
- `src/lib/profile.ts`: `UserProfile` configurable (identidad del usuario, sin PII por defecto).
- `src/lib/shift-types.ts`: registro `ShiftTypeDefinition` neutro + overrides de usuario (localStorage `anclora_shiftimport_shift_types_v1`) + resolver de alias del parser.
- `src/lib/storage.ts`: persistencia en `localStorage` (sync remoto opt-in vía `VITE_ENABLE_REMOTE_STORAGE`).
- `src/lib/week.ts`, `src/lib/time.ts`: cálculos de calendario, fechas y horas.
- `src/lib/shifts.ts`: lógica de negocio de turnos y métricas.
- `src/ingestion/`: ingesta de cuadrantes PDF — `core/` (primitivas puras: items de texto, normalización, tokens, clustering, detección de fila, construcción de turnos), `profiles/` (perfiles declarativos TYPE_A/TYPE_B con umbrales y tokens), `parsers/` (pipeline puro sobre items + API de fichero con PDF.js), `analysis.ts` + `assistant.ts` (análisis de calidad y asistente de formato posicional, Phase 1A), `tabular-assistant.ts` (fallback del asistente para CSV roster/grid sin layout posicional), `diagnostics.ts` (Phase 1B: modelo canónico de estados de importación READY/NEEDS_USER_INPUT/PARTIAL/BLOCKED/UNSUPPORTED/FAILED + diagnósticos estructurados con recuperación guiada; la UI consume esto, nunca excepciones crudas), `vlm-trigger.ts` + `vlm-client.ts` + `vlm-raster.ts` (fallback visual server-side `/api/ingestion/vlm` para pdf/image cuando el pipeline determinista no puede leer el documento: solo con sesión activa, resultado siempre con techo REVIEW, fallos como diagnósticos VLM_* no bloqueantes — nunca sustituye un resultado determinista usable).
- `sdd/`: especificaciones de producto.
- `db/migrations/` + `db/migrate.mjs`: esquema PostgreSQL versionado (Fase 1). Aplicar mediante `npm run db:migrate`, que obtiene credenciales de las variables del proyecto Vercel (scope `development`, solo scope de variables) para conectar a Neon Production `main`.
- **Antes de diagnosticar contra la base de datos real, lee `docs/db-environments.md`**: todas las ramas Git usan exclusivamente la rama Neon `main` de producción (`holy-cake-85660318`, `br-shy-smoke-b1lyvv58`). Nunca imprimas una connection string; valida el fingerprint seguro del endpoint.
- Vacaciones (F2, apagado por defecto con `TIME_OFF_ENABLED` / `VITE_TIME_OFF_ENABLED`): `api/me/time-off-requests*` (SELF por construcción), `api/_lib/{time-off,time-off-data,approval-eligibility,flags}.js`, UI en `src/components/requests/` (montada en `RequestStatus`). Contrato: spec de planificación/vacaciones §4.2/§4.3; migración `0050`.
- `api/`: Vercel Functions multi-tenant sobre Neon (Fase 1). `_lib/auth.js` (sesiones cookie + contexto de seguridad multi-org sin fallback silencioso), `_lib/data.js` (data-access org-scoped, tests con sql fake), `auth/`, `session/`, `employees/`, `imports/`, `shifts/`, `memberships/` (gestión B2B mínima, solo ADMIN), `organizations/reset.js` (restaurar datos operativos de la org, solo ADMIN, transaccional), `ingestion/vlm.js` (fallback VLM autenticado + rate-limited; SOLO con `VLM_PROVIDER=fake` acepta los headers dev/test `x-vlm-fake-behavior`/`x-vlm-fake-delay-ms` para QA sin reiniciar — con provider real se ignoran). Aislamiento por `organization_id` forzado en backend, nunca en frontend.
- `src/components/AuthScreen.tsx`: pantalla de login contractual (ANCLORA_AUTH_LOGIN_SCREEN_CONTRACT v1.3.0). `src/components/ui/ModalShell.tsx`: primitive modal común (ESC, click-outside, focus trap, ARIA, modo blocking) para modales nuevos; variante `workspace` (shell de altura fija sin scroll exterior, usada por `MembersModal`: header/tabs/toolbar fijos y scroll solo en la región interna que lo necesita).
- QA E2E funcional contractual: `npm --prefix qa/e2e-acceptance run test:qa-mirror` contra código `development` local + Neon `main` + QA Mirror. Las suites de aislamiento multi-tenant pueden usar fixtures sintéticos con `runId` y teardown; la integración PostgreSQL Docker de calendario efectivo es un fallback opcional.
- Backend legacy en saneamiento: `server.mjs`, `server-export.mjs`, `proxy-server.mjs`. El antiguo `/api/shifts` global sin auth fue reemplazado por la API autenticada.
- Modelo multi-tenant: Organization (personal=B2C / company=B2B), User (acceso), Membership (rol OWNER/ADMIN/PLANNER/EMPLOYEE + scopes ORGANIZATION/AREA/SELF), Employee (persona del cuadrante, user_id opcional), Import (documento), Shift (siempre con organization_id + employee_id). Ver `docs/fase1-multitenant.md` y `docs/roadmap/shiftimport-mvp-v2/R0/RBAC-MODEL.md`.
- Modo invitado local-first intacto: sin sesión, todo sigue en `localStorage`. Con sesión, persistencia remota por empleado; migración one-shot local→remoto (sin borrar la copia local).

## Comandos útiles
- `npm run dev`: desarrollo local sobre Neon canónica (sin Docker). `npm run dev:docker`: fallback explícito con Postgres local.
- `npm run qa:mirror:refresh [-- --dry-run]`: reconstruye `ShiftImport — QA Mirror` (solo 2026) desde `ShiftImport` (READ ONLY). Nunca escribir en `ShiftImport`.
- `npm run build`: validación principal (tsc + vite build).
- `npm run lint`: linting estricto (`--max-warnings 0`).
- `npm test`: Vitest (src + api).
- `npm run test:f2`: verificación focal de vacaciones (dominio, elegibilidad, rutas, UI, migración). E2E real: `npm --prefix qa/e2e-acceptance run test:f2` (runtime con `TIME_OFF_ENABLED=true`).
- `npm run db:migrate:status`: inspeccionar estado de migraciones en modo solo lectura (detecta pendientes, huecos de secuencia y alteraciones).
- `npm run db:migrate`: aplicar migraciones Neon de forma secuencial y controlada (obtiene credenciales de las variables del proyecto Vercel con scope `development` y las acreditaciones de rama requeridas por el runner; no carga `.env.local`).
- `node --env-file=.env.local scripts/smoke-api.mjs`: smoke test E2E de la API (crea y limpia datos sintéticos con runId).

## Convenciones del proyecto
- Fechas ISO `YYYY-MM-DD`; horas `HH:mm`.
- La app muestra meses 0-indexados internamente y días ISO en la UI/datos.
- La importación nunca escribe directamente en almacenamiento: preview editable primero.
- Ramas Git: `development` (trabajo diario), `staging`, `production`, `main`; todas usan Neon `main`. Entrega continua (D-2026-0066): el trabajo terminado y validado se publica, promociona (`development → staging → production → main`), despliega, comprueba y sincroniza sin pedir confirmación, salvo restricción expresa del propietario.
- Commits semánticos pequeños; staging explícito (nunca `git add .`).

## Reglas para cambios
- Mantener el flujo: detectar, previsualizar, editar y confirmar.
- Multi-tenant: toda operación de datos pasa por `api/_lib/data.js` con contexto de sesión; prohibido confiar en IDs de organización/empleado enviados por el cliente sin validar pertenencia. Ningún Shift sin `organization_id` + `employee_id`. Conflicto de re-importación = organization + employee + fingerprint, nunca solo fecha.
- Nada de PII hardcodeada: identidad de usuario vive en `UserProfile` configurable (Phase 0).
- Tipos de turno configurables vía `ShiftTypeDefinition`; JT no es feature especial.
- La importación nunca falla en silencio ni desaparece en silencio: el análisis usa estados canónicos + diagnósticos estructurados en `src/ingestion/diagnostics.ts` (Phase 1B), y la escritura registra el resultado superior (`completed`/`partial`/`blocked`/`failed`) en el histórico. Cero turnos nunca es "Correcto"; un código de turno desconocido nunca se descarta sin avisar; el mes/año seleccionado por el usuario es autoritativo (conflicto = `MONTH_MISMATCH` bloqueante con elección explícita).

## Tipos de turno configurables
- El registro efectivo es `DEFAULT_SHIFT_TYPES` (neutro: Regular, Libre, Vacaciones, Extras) + overrides del usuario en localStorage (`anclora_shiftimport_shift_types_v1`).
- API en `src/lib/shift-types.ts`: `getShiftTypes()` (registro efectivo), `loadShiftTypeOverrides`/`saveShiftTypeOverrides`, `mergeShiftTypeOverrides`, `upsertShiftType`, `setShiftTypeAlias`, `resolveShiftTypeId` (alias personalizados → alias por defecto → match por id/label).
- Estadísticas: se calculan solo sobre el **calendario efectivo** (`src/lib/effective-calendar.js`, contrato `docs/product/EFFECTIVE_CALENDAR_CONTRACT.md`). `origin` es procedencia, no criterio de cómputo. `JT` (Jefe de Turno) es una función legada (`duty_role=shift_lead`), nunca horas adicionales. Objetivos anuales por empleado y año (`employee_annual_targets`, minutos).
- Los tipos/alias específicos de empresa heredados de GroundSync (JT, `dl`, `aj`, `td`) NO son defaults del producto: viven en `SHIFT_TYPE_PRESET_EXAMPLE`. Para restaurar el comportamiento heredado: `mergeShiftTypeOverrides(SHIFT_TYPE_PRESET_EXAMPLE)`.
- Existe UI de gestión en `SettingsModal`, pestaña **Tipos de turno**, con alta, edición de color, "cuenta como trabajo" y archivado; la capacidad también está disponible vía API + persistencia. Además, el asistente de importación (Phase 1B) aprende alias/tipos al clasificar códigos desconocidos: `codeTimes` en el `UserFormatProfile` + `applyTokenAliasesToShiftTypes`.
- Fixtures de tests siempre sintéticos; nunca cuadrantes reales.
- Evitar dependencias nuevas sin razón clara; el repo es ligero y mayormente frontend.
- No renombrar ni referenciar GroundSync salvo como provenance histórica.

## Riesgos conocidos
- El parser PDF es la parte más frágil; heurísticas acopladas a formatos concretos (en extracción a perfiles, Phase 0).
- Riesgo de duplicados al importar repetidamente: deduplicación semántica en Phase 0.
- Mensajes de commit heredados en la historia contienen PII del origen; por eso el repo es privado.

## Pistas para futuros agentes
- Antes de tocar el parser, revisar `sdd/` y los perfiles de ingesta.
- Verificar de forma proporcional al impacto del cambio según `AGENT_EXECUTION_POLICY.md` §13 (tests unitarios/regresión focales primero; no lanzar `lint`, `build` ni suites E2E completas para cambios localizados salvo que el impacto o una entrega lo exijan).
- Si cambias `ImportModal`, verifica que siga permitiendo editar y borrar filas antes de confirmar.
- **Obligaciones estrictas de base de datos** (solo cuando la tarea toque esquema, migraciones o consultas de base de datos; ver `.anclora/PRODUCTION_RUNTIME.md` §3-§4):
  - Antes de realizar cualquier tarea sobre base de datos, ejecutar `npm run db:migrate:status`.
  - Identificar explícitamente el proyecto Neon (`holy-cake-85660318`) y la rama única de destino `main` (`br-shy-smoke-b1lyvv58`).
  - Comprobar que el comando de estado es de solo lectura y verificar el ledger de migraciones.
  - **NUNCA** ejecutar migraciones a mano ni ejecutar scripts DDL destructivos en la rama Neon `main` persistente.
  - Para pruebas, suites y validaciones de integración, usar exclusivamente organizaciones, usuarios y external IDs sintéticos con `runId` único dentro de Neon `main`; el teardown debe ejecutarse siempre y verificar cero residuos.
  - Consultar `docs/db-environments.md` y `docs/database/NEON_MAIN_MIGRATION_BASELINE.md` antes de diagnosticar o planificar cambios de esquema.

<!-- ANCLORA-AOS:START -->
## AOS bootstrap

This repository follows AOS (`AUTHORITY=anclora-governance`). Resolve canonical Governance ([AOS Adoption Standard](../anclora-governance/standards/AOS_ADOPTION_STANDARD.md)) and this repository's runtime contract `.anclora/PRODUCTION_RUNTIME.md`. Use `.anclora/AGENT_PROJECT_CONTEXT.md` as the minimal task router and `.anclora/AOS_ADOPTION.md` for adoption and exceptions, loading each only as the task requires. Do not assume generic defaults when a contract exists.
<!-- ANCLORA-AOS:END -->
