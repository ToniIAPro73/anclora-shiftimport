# Piloto de diseño — Anclora ShiftImport (`D-2026-0075`)

- **Pantalla piloto:** `ReconciliationModal` de Safe Import (`src/components/shift-dashboard/ReconciliationModal.tsx` + `CalendarModals.css`).
- **Coherencia DS:** consumidor de referencia (`FOUNDATIONS`, `@anclora/design-system#v1.0.0`, 8 hojas CSS). Pendiente futuro en DS: añadir bloque `.product-anclora-shiftimport` en `src/themes/product.css` y actualizar SHA en `ecosystem-adoption.inventory.json:42`.
- **Stitch (`projects/14198512114408028108`, `assets/c047a8d0dd684a55922fe3c3934771c6`, datos sintéticos):**
  - Claro desktop: `docs/design-pilot/evidence/stitch/stitch-recon-light.{html,png}` (`aria_current=1`, `role_dialog=1`, `aria_modal=1`).
  - Oscuro desktop: `docs/design-pilot/evidence/stitch/stitch-recon-dark.{html,png}` (`aria_current=1`, `role_dialog=1`, `aria_modal=1`).
  - Oscuro móvil: `docs/design-pilot/evidence/stitch/stitch-recon-mobile-dark.{html,png}` (`aria_current=1`, `role_dialog=1`, `aria_modal=1`).
- **Comparación y mejoras aplicadas:** Se conserva `ReconciliationModal` y sus tokens reales (Stitch introdujo azul genérico `#2563EB` ajeno a `--color-gold`/`--color-accent`). Mejoras justificadas de WCAG 2.2 AA en `CalendarModals.css`:
  - `.eff-button--icon`: `36px` → `44px` × `min-height: 44px`.
  - `.recon-pager__pages .eff-button`: `34px` → `44px` × `44px`.
  - Móvil `.recon-row__actions .eff-button:first-child`: `min-height: 40px` → `44px`.
- **Validaciones:** `npx vitest run src/components/shift-dashboard/ReconciliationModal.test.tsx` (`22/22` PASS), `npm run build` (`tsc && vite build`, PASS). `e2e:visual` no ejecutado en este turno (requiere entorno completo E2E y datos autenticados de ShiftImport).
- **Contratos:** `ReconciliationWorklist`, `KeepCurrentDialog` y lógica de importación intactos.
