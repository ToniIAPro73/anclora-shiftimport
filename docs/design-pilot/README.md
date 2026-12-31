# Piloto de diseño — Anclora ShiftImport (`D-2026-0075`)

- **Pantalla piloto:** `ReconciliationModal` de Safe Import (`src/components/shift-dashboard/ReconciliationModal.tsx` + `CalendarModals.css`).
- **Coherencia DS:** consumidor de referencia (`FOUNDATIONS`, `@anclora/design-system#v1.0.0`, 8 hojas CSS). **Decisión sobre tema DS:** no se crea `.product-anclora-shiftimport` en `anclora-design-system` — el puente `data-theme` actual en `src/index.css` cubre el contrato sin necesidad demostrada de cambio transversal.
- **Stitch (`projects/14198512114408028108`, `assets/c047a8d0dd684a55922fe3c3934771c6`, datos sintéticos):**
  - Claro desktop: `docs/design-pilot/evidence/stitch/stitch-recon-light.{html,png}` (`aria_current=1`, `role_dialog=1`, `aria_modal=1`).
  - Oscuro desktop: `docs/design-pilot/evidence/stitch/stitch-recon-dark.{html,png}` (`aria_current=1`, `role_dialog=1`, `aria_modal=1`).
  - Oscuro móvil: `docs/design-pilot/evidence/stitch/stitch-recon-mobile-dark.{html,png}` (`aria_current=1`, `role_dialog=1`, `aria_modal=1`).
  - **Conservación de evidencias:** `.gitignore:94` (`evidence/`) excluye intencionadamente `docs/design-pilot/evidence/stitch/` del historial Git. Se conservan en disco local sin alterar `.gitignore`.
- **Mejoras aplicadas (WCAG 2.2 AA en `CalendarModals.css`):**
  - `.eff-button--icon`: `36px` → `44px` × `min-height: 44px`.
  - `.recon-pager__pages .eff-button`: `34px` → `44px` × `44px`.
  - Móvil `.recon-row__actions .eff-button:first-child`: `min-height: 40px` → `44px`.
- **Validaciones:** `npx vitest run src/components/shift-dashboard/ReconciliationModal.test.tsx` (`22/22` PASS), `npm run build` (`tsc && vite build`, PASS).
- **Bloqueo de `e2e:visual` (sin promoción):** `qa/e2e-acceptance/local-setup.ts:1,14` inserta fixtures directamente en Neon `main` leyendo `DATABASE_URL` de `.env.local` y no hay PostgreSQL local aislado activo (`5432`/`5433`/`54329` cerrados). Por seguridad no se ejecutó `e2e:visual` ni se promocionó a `main`.
- **Contratos:** Safe Import (`ReconciliationWorklist`, `KeepCurrentDialog`, lógica de importación) intacto.
