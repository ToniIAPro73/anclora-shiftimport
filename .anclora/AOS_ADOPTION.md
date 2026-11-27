# AOS Adoption Declaration

Declaración de adopción AOS para `anclora-shiftimport`.

## Metadatos

- Repository Name: anclora-shiftimport
- Repository Owner: ToniIAPro73
- Adoption Status: adopted
- AOS Version: 0.2.0
- Adoption Date: 2026-08-18
- Last Reviewed: 2026-09-06
- Governance Level: Level 3 (autoridad local de producto)

## Propósito del repositorio

Anclora ShiftImport: importador inteligente de cuadrantes para trabajadores por turnos (producto Premium B2C/prosumer). Convierte cuadrantes en PDF, imagen o formatos compatibles en un calendario personal estructurado, revisable y exportable. Derivado comercial de `anclora-groundsync` con historia Git preservada; GroundSync permanece operativo como producto independiente.

## Fuentes AOS referenciadas

- Constitution: `../../anclora-governance/constitution/`
- MASTER_DECISIONS: `../../anclora-governance/knowledge/MASTER_DECISIONS.md`
- CURRENT_STATE: `../../anclora-governance/knowledge/CURRENT_STATE.md`
- SOURCE_OF_TRUTH_REGISTRY: `../../anclora-governance/knowledge/SOURCE_OF_TRUTH_REGISTRY.md`
- Standards: `../../anclora-governance/standards/`
- Playbooks: `../../anclora-governance/playbooks/`
- Templates: `../../anclora-governance/templates/`
- Operational Registry delegado (Bóveda): `../../anclora-vault/00-governance/` (censo `registry/ecosystem-repos.json`, contratos `contracts/`)

## Fuentes oficiales locales

| Tipo de conocimiento | Ruta local | Owner | Relación con AOS |
| --- | --- | --- | --- |
| Contexto de agente del repositorio | [`AGENT_PROJECT_CONTEXT.md`](AGENT_PROJECT_CONTEXT.md) | ShiftImport | Fuente local subordinada al protocolo AOS de agentes (v1.0). |
| Identidad y guía de agente | [`../AGENTS.md`](../AGENTS.md) | ShiftImport | Local, subordinada |
| Contrato operativo de runtime | [`PRODUCTION_RUNTIME.md`](PRODUCTION_RUNTIME.md) | ShiftImport | Contrato operativo local canónico (v1.0). |
| Specs de producto (SDD) | [`../sdd/`](../sdd/) | ShiftImport | PD local |
| Copias de contratos de marca | [`../docs/standards/`](../docs/standards/) | Vault (canónico) | Copia local de referencia; el canónico vive en la vault |

## Resolución de alcance UI transversal

Desde 2026-10-30, `anclora-shiftimport` queda formalmente cubierto por `MODAL_CONTRACT`: su registro AOS lo clasifica como consumidor de contratos y del Design System. La incertidumbre documentada en la especificación histórica `sdd/features/ux-remediation-codex-2026-09/00_PRODUCT_SPEC.md` queda resuelta por la regla de alcance vigente en la fuente canónica de Vault y su validador; los documentos históricos conservan el contexto de su fecha.

## Adopción de Gobernanza QA Proporcional y Economía Adaptativa

- PROPORTIONAL_QA_CONTRACT_ADOPTED=true
- BATCHED_VALIDATION_CONTRACT_ADOPTED=true
- QA_MODE_DEFAULT=AUTO
- QA_OVERRIDE_MODEL_ADOPTED=true
- FAST_MINIMUM_SUFFICIENT_TESTING_ADOPTED=true
- FAST_FULL_SUITE_PROHIBITION_ADOPTED=true
- STOP_WHEN_SUFFICIENT_EVIDENCE_ADOPTED=true

- ADAPTIVE_TOKEN_ECONOMY_CONTRACT_ADOPTED=true
- CAVEMAN_MODE_DEFAULT=AUTO
- CAVEMAN_TASK_LEVEL_REEVALUATION=true
- CAVEMAN_OVERRIDE_MODEL_ADOPTED=true

- AUTHORITY=anclora-governance
- WORKSPACE_POLICY_STATUS=DEPRECATED_COMPATIBILITY_PROJECTION (ANCLORA_WORKSPACE_AGENT_POLICY.md; not an authority)

## Política de decisiones locales

Decisiones de producto (PD) se registran en `sdd/`. ED → AOS `MASTER_DECISIONS`; OD → mecanismo CHG de la vault (`00-governance/decisions/`); EX → esta declaración. Una decisión, una fuente canónica. Las decisiones P5.3 (OWNER sin ADMIN, Employee opcional, áreas opcionales, plan pre-billing y pasos Team-only) están registradas en `sdd/decisions/`.

## Excepciones y desviaciones

| ID | Regla/autoridad afectada | Razón | Owner | Status | Created | Review date o trigger | Condición de resolución |
| --- | --- | --- | --- | --- | --- | --- | --- |
| EX-SI-001 | Contrato de ramas (default `main`) | Decisión de producto: default branch `development`; modelo development/staging/production/main desde genesis | ToniIAPro73 | ACCEPTED | 2026-08-18 | Revisar al cerrar Phase 1 | Decisión humana de promoción de modelo |

## Política de upgrade AOS

Revisar nuevas versiones de AOS al inicio de cada fase de producto (Phase 1, Phase 2, …) o cuando lo indique `CURRENT_STATE.md`.

## Adopción de D-2026-0055 — Migration-Safe Promotion Gate

- D-2026-0055 está adoptada para ShiftImport mediante `.github/workflows/production-migrations.yml` y el emisor canónico adaptado a su runner PostgreSQL.
- La atestación consulta exclusivamente el ledger `_migrations` y exige que `node db/migrate.mjs --status` verifique `UP_TO_DATE`, checksums, continuidad y materialización del esquema. Este workflow no ejecuta migraciones, DDL ni escrituras de datos.
- El contrato de runtime declara el workflow protegido, Environment, runner de solo lectura y fingerprint no secreto derivado del destino canónico.
- **Activación GitHub pendiente:** crear/configurar el Environment `production-migrations` con revisor requerido `ToniIAPro73`, rama permitida `development` y secret de Environment `DATABASE_URL` apuntando a Neon `main` sin pooler. La identidad se valida por endpoint canónico y fingerprint; no se requiere una API key de Neon. Hasta entonces, la atestación protegida y la promoción siguen bloqueadas.

## Historial de adopción

| Fecha | AOS Version | Cambio | Owner |
| --- | --- | --- | --- |
| 2026-08-18 | 0.2.0 | Adopción inicial en Commercial Genesis | ToniIAPro73 |
| 2026-09-06 | 0.2.0 | Revisión P0 post-auditoría: documentación, evidencia E2E compacta y estado del MVP contrastados contra `development` | Codex |
| 2026-09-06 | 0.2.0 | Revisión P5.1: shell de aplicación y navegación role-aware añadidas sin cambios de dominio, API o DB | Codex |
| 2026-09-06 | 0.2.0 | Revisión P5.2: navegación operacional, frontera temporal Importar/Añadir/Planificar y Approval Lite integrados sin migración | Codex |
| 2026-09-06 | 0.2.0 | Revisión P5.3: onboarding plan-aware, OWNER válido sin ADMIN/Employee/áreas y decisiones PD registradas | Codex |
| 2026-09-25 | v2.0 | Adopción de política canónica de QA proporcional, cadencia de puertas por lotes (BATCHED) y modelo de overrides explícitos. | ToniIAPro73 |
| 2026-09-25 | v2.1 | Adopción de economía adaptativa (CAVEMAN_MODE=AUTO) y endurecimiento FAST QA (sin suites completas por defecto, mínimo suficiente, detención ante evidencia suficiente). | ToniIAPro73 |
| 2026-11-27 | D-2026-0055 | Runner de atestación Migration-Safe integrado con verificación read-only del ledger ShiftImport; activación del Environment de GitHub pendiente. | Codex |

## Documentos relacionados

- [`../README.md`](../README.md)
- [`../sdd/`](../sdd/)
- Dossier canónico: [`../../anclora-vault/20-products/shiftimport/dossier.md`](../../anclora-vault/20-products/shiftimport/dossier.md)

<!-- ANCLORA-AOS:START -->
ANCLORA_AOS_AUTHORITY=anclora-governance
Canonical rules: [AOS Adoption Standard](../../anclora-governance/standards/AOS_ADOPTION_STANDARD.md). Repository-specific facts remain in this repository's `.anclora/` contracts.
<!-- ANCLORA-AOS:END -->
