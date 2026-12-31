# Piloto de diseño — Anclora ShiftImport (`D-2026-0075`)

- **Pantalla piloto:** `ReconciliationModal` de Safe Import (`src/components/shift-dashboard/ReconciliationModal.tsx` + `CalendarModals.css`).
- **Coherencia DS:** consumidor de referencia (`FOUNDATIONS`, `@anclora/design-system#v1.0.0`, 8 hojas CSS). Sin bloque `.product-anclora-shiftimport` en DS (el puente `data-theme` en `src/index.css` cubre el contrato actual).
- **Stitch (`projects/14198512114408028108`, `assets/c047a8d0dd684a55922fe3c3934771c6`, datos sintéticos):** 3 propuestas en disco local (`docs/design-pilot/evidence/stitch/`, excluidas por `.gitignore:94:evidence/`).
- **Mejoras aplicadas (WCAG 2.2 AA en `CalendarModals.css`):** objetivos `44px` en `.eff-button--icon`, `.recon-pager__pages .eff-button` y móvil `.recon-row__actions .eff-button:first-child`.
- **Validaciones:**
  - `ReconciliationModal.test.tsx`: `22/22` PASS.
  - `npm run build`: PASS.
  - Login QA autorizado (`MANUAL_QA_EMAIL`) en `https://shiftimport.anclora.com/app`: **PASS** (`1440×900` y `390×844`, `theme: dark`, `overflow: false`). Sin escrituras en BD.
- **Bloqueo de `e2e:visual` (sin promoción):** `playwright.shift-compatibility.prod.config.ts --grep "AA-readable"` falló en `local-setup.ts:39` (`NeonDbError: Failed to parse URL from https://api.0.0.1/sql`) porque `DATABASE_URL` en `.env.local` y `.env.development.local` apunta a `127.0.0.1:5433` y no a un endpoint Neon serverless. No se promociona hasta aportar el `DATABASE_URL` de QA/Neon o adaptar `local-setup.ts` a sesión QA existente.
- **Contratos:** Safe Import intacto.
