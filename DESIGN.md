# DESIGN.md — Anclora ShiftImport

> **Document status:** Pilot active (2026-12-31) — following `D-2026-0075` (`DESIGN_ADOPTION_STANDARD.md`).
> **Canonical parent:** `@anclora/design-system#v1.0.0` (imports `core`, `semantic`, `primitives`, `button`, `form-field`, `toast`, `menu`, `drawer`).
> **Product scope:** `anclora-shiftimport` (Vite 5.4, React 18.3, TypeScript 5.6, Vitest, Playwright).
> **Adoption state in DS inventory:** `FOUNDATIONS` (reference consumer; no `.product-anclora-shiftimport` block in DS `product.css` yet).

## 1. Visual Identity & Brand Principles
- Multi-tenant shift scheduling, Safe Import PDF reconciliation, and team operations SaaS.
- Bilingual ES/EN (`useI18n`), zero emoji, Lucide icons (`lucide-react`), self-hosted `Inter` + `Fraunces` (app) / `DM Sans` + `JetBrains Mono` (public landing).

## 2. Inheritance vs Product-Specific Tokens
| Layer | Inherited from `@anclora/design-system` | ShiftImport (`src/index.css`) | Status |
| --- | --- | --- | --- |
| Base tokens / semantic | `tokens/core.css`, `tokens/semantic.css` | Local-first token bridge + `data-theme` (`light`/`dark`) | Conforme |
| Primitives & overlays | `primitives`, `button`, `form-field`, `toast`, `menu`, `drawer` | `ModalShell`, `SegmentedTabs`, `CalendarModals.css` | Conforme |
| Product theme block | Missing `.product-anclora-shiftimport` in DS `product.css` | Local variables in `src/index.css` | Pendiente DS futuro |
| Typography | `Inter` + `Fraunces` self-hosted `/fonts/*.woff2` | Matches DS foundations | Conforme |

## 3. Pilot Screen — Safe Import `ReconciliationModal`
- **Component:** `src/components/shift-dashboard/ReconciliationModal.tsx` (`CalendarModals.css`).
- **Structure:** Header (`AlertTriangle`, `<h2>`, pending count badge, close button), `SegmentedTabs` (`Pendientes` / `Resueltos` / `Todos`), bulk action bar (`Mantener actual`), paginated 5-column row list (Date, Effective, Proposed, Status, Actions: `Revisar` + `Ver día`), protected vacation warning badge, and accessible `<nav>` pagination (`aria-current="page"`).
- **Contracts:** strictly preserves `ReconciliationWorklist`, `ReconciliationItem`, `KeepCurrentDialog`, and all conflict resolution handlers.

## 4. Accessibility & Responsive (WCAG 2.2 AA)
- `ModalShell` (`role="dialog"`, `aria-modal="true"`, Escape & focus return), `role="tabpanel"`, `aria-current="page"` on active page, `aria-label` on checkboxes & icon buttons, `prefers-reduced-motion` support, responsive card stacking on mobile (`< 720px`).
