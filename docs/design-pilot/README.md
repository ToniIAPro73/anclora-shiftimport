# Piloto de diseño — Anclora ShiftImport (`D-2026-0075`)

- **Pantalla piloto:** `ReconciliationModal` de Safe Import (`src/components/shift-dashboard/ReconciliationModal.tsx` + `CalendarModals.css`).
- **Coherencia DS:** consumidor de referencia (`FOUNDATIONS`, `@anclora/design-system#v1.0.0`, 8 hojas CSS). Sin bloque `.product-anclora-shiftimport` en DS.
- **Stitch (`projects/14198512114408028108`, `assets/c047a8d0dd684a55922fe3c3934771c6`, datos sintéticos):** 3 propuestas en disco local (`docs/design-pilot/evidence/stitch/`, excluidas por `.gitignore:94:evidence/`).
- **Mejoras aplicadas (WCAG 2.2 AA en `CalendarModals.css`):** objetivos `44px` en `.eff-button--icon`, `.recon-pager__pages .eff-button` y móvil `.recon-row__actions .eff-button:first-child`.
- **Validaciones:**
  - `ReconciliationModal.test.tsx`: `22/22` PASS.
  - `npm run build`: PASS.
  - `npm run qa:dev-runtime` (Neon `main` vía `qa-lib.mjs`, fingerprint `68dc2fdc4edc`) + login `MANUAL_QA_EMAIL`: **PASS** en `1440×900` y `390×844` (claro y oscuro), `overflow: false`, sin escrituras ni alteración de `ShiftImport`. (`reconAvailable: false` en el mirror sin diferencias pendientes.)
- **Contratos:** Safe Import intacto.
