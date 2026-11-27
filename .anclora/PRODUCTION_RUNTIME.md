# Canonical user review and release protocol — workspace policy v2.2
CHANGES_REMAIN_UNCOMMITTED_UNTIL_VALIDATED=true
AUTO_PUSH_DEVELOPMENT=false
PREVIEW_VALIDATION_REQUIRED_BEFORE_PROMOTION=false
PREVIEW_VALIDATION_REQUIRED_FOR_DEVELOPMENT=false
PREVIEW_REQUIRED_FOR_DEVELOPMENT=false
PREVIEW_REQUIRED_FOR_PROMOTION=false
PROMOTION_REQUIRES_PREVIEW_REVIEWED_SHA=false
PROMOTION_PROTOCOL=Local changes -> QA and explicit Toni validation in development -> commit/push development -> STOP; separately authorized PROMOTE=FULL + exact validated development SHA -> one asynchronous full-chain workflow

Toni validates every change in the development environment before the agent commits or pushes it. After pushing the validated change to `development`, the agent stops. Development acceptance does not require a Vercel Preview or a Preview-reviewed SHA. Promotion is a separate task: only Toni's exact `PROMOTE=FULL` token authorizes the ordered `development` -> `staging` -> `production` -> `main` workflow, using the exact development SHA already validated by Toni. The agent dispatches one full-chain workflow per repository, does not wait for or poll CI/deployment/workflow completion, and does not verify individual target branches. That workflow rejects failed source status and branch divergence, permits pending checks, validates all target branches before writing, and updates all three refs sequentially with fast-forward pushes. Toni reviews the promoted environments.

# Anclora ShiftImport — Production Runtime Manifest

PRODUCTION_RUNTIME_MANIFEST_VERSION=2.1.0
PROMOTION_REPORT=SINGLE_SUMMARY_AT_END
PROMOTION_PARALLEL_ACROSS_REPOS=true
PROMOTION_MULTI_REPO_SCOPE_ALLOWED=true
PROMOTION_USER_VERIFIES_EACH_BRANCH=true
PROMOTION_AGENT_PER_HOP_VERIFICATION=false
PROMOTION_AGENT_POLLS_CI_OR_DEPLOYMENT=false
PROMOTION_DISPATCH_FULL_CHAIN_ONCE=true
PROMOTION_DISPATCH_IMMEDIATELY=true
PROMOTION_AGENT_WAITS_FOR_SOURCE_CI=false
PROMOTION_WAIT_FOR_WORKFLOW_COMPLETION=false
PROMOTION_STOP_ON_GATE_FAILURE=true
PROMOTION_REQUIRES_PRE_STEP_GATES=true
PROMOTION_AUTHORIZATION_TOKEN=PROMOTE=FULL
PROMOTION_MECHANISM=.github/workflows/promote.yml
PROMOTION_FLOW=development->staging->production->main
PROMOTION_SUPPORTED=true
PROMOTION_REQUIRED_CHECKS=Full code quality gate
PROMOTION_AUTHORIZED_CHECK_APPS=github-actions
SECRET_COMMIT_FORBIDDEN=true
SECRET_OUTPUT_FORBIDDEN=true
PROMOTION_FORCE_PUSH_ALLOWED=false
PROMOTION_AUTHORIZATION_CLEAR_ON_UNAUTHORIZED_PROMPT=false
PROMOTION_AUTHORIZATION_CLEAR_ON_NEW_SESSION=true
PROMOTION_AUTHORIZATION_SCOPE=CURRENT_TASK_OR_CONVERSATION
AUTO_PROMOTE=false
TEST_EXECUTION_POLICY=BATCHED
STOP_WHEN_SUFFICIENT_EVIDENCE=true
CAVEMAN_GRANULARITY=TASK
CAVEMAN_MODE_DEFAULT=AUTO
TOKEN_ECONOMY_POLICY=ADAPTIVE
QA_MODE_DEFAULT=AUTO
AUTO_PUSH_WORK_BRANCH=false
AUTO_COMMIT_AFTER_VALIDATION=false
COMMIT_PUSH_REQUIRES_EXPLICIT_USER_VALIDATION=true
DEVELOPMENT_VALIDATION_REQUIRED=true
STOP_AFTER_DEVELOPMENT_PUSH=true
PUSH_TARGET=origin/development
FEATURE_BRANCHES=DISALLOWED
DEFAULT_BRANCH=development
WORKING_BRANCH=development
ANCLORA_FLOW_CONTRACT_VERSION=2.0
ANCLORA_FLOW_VERSION=1
RUNTIME_CONTRACT_AUTHORITY=CANONICAL
STATUS=PRODUCTION_RUNTIME_CONFIRMED
LOCAL_RUNTIME_MODEL=PRODUCTION_BACKED
DO_NOT_CREATE_DEVELOPMENT_DATABASE=true
DEVELOPMENT_DATABASE_ALLOWED=false
DOCKER_REQUIRED_FOR_QA=false
VERCEL_PROJECT_ID=prj_ZY5DO2T5dxlDSqFefWEVdVSJenLW
QA_IDENTITY=qa.shiftimport@anclora.test
QA_TARGET_ORGANIZATION=ShiftImport — QA Mirror
QA_SOURCE_ORGANIZATION=ShiftImport
QA_SOURCE_READ_ONLY=true

Runtime, environment, database, migration, QA and Git rules declared in this
manifest override generic agent defaults or home-directory agent policies.

## 0. Runtime Semantics (AOS_ADOPTION_STANDARD, D-2026-0042)

Git branch ≠ execution location ≠ deployment provider ≠ provider env-var scope ≠ database target ≠ QA tenant.

```text
SOURCE_BRANCH=development

EXECUTION_LOCATION=LOCAL
LOCAL_COMMAND=npm run dev
DEPLOYMENT_PROVIDER=Vercel
VERCEL_IS_QA_EXECUTION_TARGET=false

DATABASE_PROVIDER=Neon Serverless PostgreSQL
DATABASE_TARGET=Production main
DATABASE_CREDENTIAL_SOURCE=VERCEL_PROJECT_ENV
VERCEL_ENV_SCOPE_FOR_CREDENTIALS=development

QA_IDENTITY=qa.shiftimport@anclora.test
QA_TARGET=ShiftImport — QA Mirror
QA_SOURCE=ShiftImport
QA_SOURCE_ACCESS=READ_ONLY
QA_TARGET_ACCESS=READ_WRITE

PREVIEW_REQUIRED=false
PREVIEW_PURPOSE=NOT_APPLICABLE
DOCKER_ROLE=FALLBACK
```

Reading: source code is `development`; execution is local (`npm run dev`, or `vercel dev` as a local Vercel-Functions-compatible mechanism — it is not execution on Vercel); the database is Neon Production `main`; the mutable QA tenant is `ShiftImport — QA Mirror`; credentials come from the Vercel project env vars and `VERCEL_ENV_SCOPE_FOR_CREDENTIALS=development` is only the variable scope used to obtain them, not a database environment. Vercel is never the QA execution target.

## 1. Application Identity

APPLICATION_NAME=Anclora ShiftImport
REPOSITORY=anclora-shiftimport
APPLICATION_TYPE=fullstack
FRAMEWORK=Vite + React 18 + Tailwind CSS + Vercel Functions (/api/*) + TypeScript

## 2. Runtime Topology

FRONTEND_PROVIDER=Vercel
BACKEND_PROVIDER=Vercel Serverless Functions (/api/*)
PRODUCTION_DOMAIN=shiftimport.anclora.com
PRODUCTION_DEPLOYMENT_PROVIDER=Vercel

```text
Browser
   ↓
Vercel Frontend (Vite Single Page Application)
   ↓
Vercel Serverless Functions (/api/*)
   ├── Neon Production Database (neondb)
   └── Resend API (Transactional Email)
```

## 3. Production Database Contract

DATABASE_PROVIDER=Neon Serverless PostgreSQL
DATABASE_PROJECT=holy-cake-85660318
DATABASE_PROJECT_ID=holy-cake-85660318
DATABASE_BRANCH=main
DATABASE_NAME=neondb
DATABASE_REGION=eu-central-1 (AWS c-5.eu-central-1.aws.neon.tech)
DATABASE_ENDPOINT=ep-lingering-dew-b1atfd0w-pooler.c-5.eu-central-1.aws.neon.tech
DATABASE_ENDPOINT_UNPOOLED=ep-lingering-dew-b1atfd0w.c-5.eu-central-1.aws.neon.tech
DATABASE_RUNTIME_SCOPE=production
LOCAL_DATABASE_SCOPE=production

Local development intentionally connects to the Production database.

This is the Anclora operating model.

Do not create or switch to a Development, Preview, Staging, ephemeral,
local or alternate database unless Toni explicitly requests it.

## 4. Database Migration Contract

DATABASE_SCOPE=production
LOCAL_DATABASE_SCOPE=production

MIGRATION_SYSTEM=Custom forward-only SQL runner (db/migrate.mjs tracking _migrations)
MIGRATION_STRATEGY=CUSTOM_FORWARD_ONLY
MIGRATION_DIRECTORY=./db/migrations
MIGRATION_RUNNER=npm run db:migrate (scripts/qa/db-migrate-runtime.mjs loads credentials from the Vercel project env vars (scope development, see section 0) -> Neon Production main; applies pending migrations)
MIGRATION_STATUS_CHECK=npm run db:migrate:status (same production-backed runtime; strictly read-only; does not load repo .env.local)
MIGRATION_RUNNER_WORKFLOW=.github/workflows/production-migrations.yml
MIGRATION_ENVIRONMENT=production-migrations
MIGRATION_ATTESTATION_RUNNER=node db/migrate.mjs --status (read-only ledger and schema verification)
DATABASE_TARGET_FINGERPRINT=sha256:13ccddf514334e204fcce283597b8cdf8ca11d19581e936edbbe1dd1bef4d96f

SCHEMA_CHANGES_ALLOWED=true
PRODUCTION_MIGRATIONS_ALLOWED=true
MIGRATION_CONFIRMATION_REQUIRED=false

DATA_MIGRATIONS_ALLOWED=true
BACKFILLS_ALLOWED=true
INDEX_CHANGES_ALLOWED=true
CONSTRAINT_CHANGES_ALLOWED=true
RLS_POLICY_CHANGES_ALLOWED=true

BACKWARD_COMPATIBILITY_PREFERRED=true

DESTRUCTIVE_CHANGES_ALLOWED_WHEN_REQUIRED_BY_IMPLEMENTATION=true

RANDOM_DATABASE_RESET_ALLOWED=false
UNRELATED_PRODUCTION_DATA_DELETION_ALLOWED=false

When an implementation requires schema modifications (such as CREATE TABLE,
ALTER TABLE, ADD/DROP COLUMN, INDEX, FOREIGN KEY, CONSTRAINT, ENUM, VIEW,
FUNCTION, TRIGGER, POLICY, RLS, BACKFILL, or DATA TRANSFORMATION), the agent
is authorized to create the migration, validate it, check Production, apply
it to Production, and continue with QA/E2E without requesting additional
confirmation.

Production database migrations should remain backward-compatible with the
currently deployed application whenever technically reasonable, because the
database migration may be applied before the validated development commit is
promoted to the Production application branch. Prefer expand -> migrate -> contract
patterns when appropriate.

## 5. Storage Contract

VERCEL_BLOB_REQUIRED=false

ShiftImport does not use Vercel Blob stores. The application operates with
local-first in-browser storage (IndexedDB/localStorage) for spreadsheet ingestion
and editing, alongside Neon PostgreSQL serverless persistence for organizational
data, members, and temporal shift models. Standard browser window.Blob() APIs
used for client-side CSV/file export must not be confused with Vercel Blob infrastructure.

## 6. Authentication Contract

AUTH_MODEL=Cookie session-based authentication with cryptographic hashing (session_token HttpOnly)
SESSION_STORAGE=PostgreSQL sessions table (Neon Production)
USER_STORAGE=PostgreSQL users table (Neon Production)
OAUTH_PROVIDERS=Google OAuth, GitHub OAuth integration seams (/api/auth/oauth/*)
PASSWORD_MODEL=scrypt key derivation function (Node.js crypto scryptSync) with salt

## 7. Email Contract

EMAIL_PROVIDER=Resend
EMAIL_ENV_CONTRACT=RESEND_API_KEY
EMAIL_FROM_CONTRACT=Anclora Shiftimport <antonio@anclora.com> (AUTH_EMAIL_FROM)
EMAIL_USAGE=Transactional email delivery (access invitations, password reset links)

## 8. External Integrations

ACTIVE:
- Resend API (Transactional email delivery via RESEND_API_KEY)
- Google OAuth / GitHub OAuth (Authentication integration seams active in Production Vercel via GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_OAUTH_CALLBACK_URL, GITHUB_OAUTH_CLIENT_ID, GITHUB_OAUTH_CLIENT_SECRET, GITHUB_OAUTH_CALLBACK_URL)

OPTIONAL:
- VLM Fallback (Server-side vision language model for degraded PDF/image ingestion; uses fake behavior or optional external provider via VLM_PROVIDER, VLM_API_KEY, VLM_API_URL)
- Remote Shift Synchronization (Feature-flagged; local-first by default unless VITE_ENABLE_REMOTE_STORAGE=true)
- Local OAuth Testing (Social login credentials are optional in local development; application falls back cleanly to local password session authentication)

DISABLED:
- None

## 9. Local Environment Contract

Environment files:
- `.env.local` (located in repository root, mode 0600, strictly gitignored)
- `.env.development.local` (located in repository root, mode 0600, strictly gitignored)

Effective Vite Precedence:
```text
.env
  < .env.local
  < .env.development
  < .env.development.local
```

LOCAL_RUNTIME_MODEL=PRODUCTION_BACKED

Production resource variables must resolve to Production resources even when
the application itself is running locally.

### Separation of Variables:
- PRODUCTION_RESOURCE_VARIABLES:
  - `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `PGHOST`, `POSTGRES_URL` → Production Neon PostgreSQL
  - `RESEND_API_KEY` → Production Resend API
  - `AUTH_EMAIL_FROM` → Production verified sender address
  - `AUTH_APP_URL` → Production application base URL
  - `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` → Production OAuth apps
- LOCAL_ONLY_RUNTIME_VARIABLES:
  - `SEED_ALLOW_ENV="development"` → Local execution guard for db/seed-dev.mjs

### Critical Clarification on SEED_ALLOW_ENV:
SEED_ALLOW_ENV="development" only satisfies the application's local execution
guard. It DOES NOT mean that a Development database is being used. The local
database connection remains the Production database. Any seed operation executed
with this environment therefore writes to Production unless the seed command
explicitly uses another connection. Agents must treat local seeding as a Production
database write operation.

## 10. Local Runtime Exceptions

VARIABLE=AUTH_APP_URL
CANONICAL_VALUE=https://shiftimport.anclora.com
TEMPORARY_LOCAL_VALUE=http://localhost:5173
WHEN_ALLOWED=Only when a specific local callback, invitation acceptance, or password reset redirection test technically requires the local origin.
RESTORE_REQUIRED=true

## QA Contract

QA_POLICY=WORKSPACE_PROPORTIONAL
FAST_TARGETED_TESTING_POLICY=MINIMUM_SUFFICIENT_SET
FAST_FULL_TEST_SUITE_ALLOWED=false
FULL_GATES_AFTER_EVERY_EDIT=false
REPEAT_UNCHANGED_SUCCESSFUL_GATES=false
VISUAL_QA_EXECUTION=BY_QA_MODE

QA_MINIMUM_FOR_DATABASE_MIGRATION=FULL
QA_MINIMUM_FOR_AUTH=FULL
QA_MINIMUM_FOR_RELEASE_PROMOTION=FULL

QA_AUTH_MODEL=DEDICATED_USER
QA_IS_DEDICATED=true
QA_IS_REAL_USER=false
REAL_USER_AS_QA_ALLOWED=false
QA_SCOPE=production
QA_REUSE=true
QA_CREATE_IF_MISSING=true
QA_DELETE_AFTER_TEST=false
QA_CREATION_CONFIRMATION_REQUIRED=false
QA_PERSISTENT_IDENTITY=qa.shiftimport@anclora.test

For dedicated human QA: Use designated production test identity. Never use Toni's personal account or operational admins as QA accounts. Never delete test account after testing.

## 12. Git Workflow Contract

WORK_BRANCH=development
CREATE_FEATURE_BRANCH=false
EXPLICIT_PROMOTION_ALLOWED=true
PROMOTION_ORDER=development->staging->production->main
PROMOTION_OLD_AUTHORIZATION_PERSISTS=false
PREVIEW_VALIDATION_REQUIRED_BEFORE_PROMOTION=false
PROMOTION_REQUIRES_PREVIEW_REVIEWED_SHA=false

```text
development local
   ↓
implementation
   ↓
migration if needed
   ↓
verification according to canonical QA mode
   ↓
commit
   ↓
push origin/development
   ↓
STOP
```

Agents must NOT create feature/fix/task/agent branches unless Toni explicitly
requests one for the current mission.

Promotion to staging / production / main is not automatic. An explicit current
user request authorizes a separate promotion operation, subject to the workspace
Canonical Promotion Policy and this repository's release gates. Preserve the
validated development commit SHA whenever branch topology allows fast-forward
promotion, and stop on any failed gate; never force-push or infer permanent
authorization from an older task.

## 13. Agent Startup Contract

Before executing tasks, the agent must read and apply in order:
1. Current explicit instructions from Toni
2. Canonical Governance (`AUTHORITY=anclora-governance`; the workspace policy file is a compatibility projection)
3. Repository bootstrap (`../AGENTS.md`)
4. `.anclora/AGENT_PROJECT_CONTEXT.md` (bootstrap, task routing, and authority map)
5. `.anclora/PRODUCTION_RUNTIME.md` (this manifest as operative runtime contract)
6. `.anclora/AOS_ADOPTION.md` (governance, decisions, exceptions)
7. Repository-specific instructions (`CLAUDE.md`, `GEMINI.md`, etc., when present)

## 14. Forbidden Defaults

- Do not create Development DB by default.
- Do not create Preview DB by default.
- Do not require a Preview deployment or reviewed Preview SHA for development acceptance or general promotion.
- Keep `qa:preview:smoke` optional; it is an additional check, not an ordinary development gate.
- Do not create temporary feature branches.
- Do not replace Production env with Development env.
- Do not delete persistent QA user after testing.
- Do not automatically promote after development push; `STOP_AFTER_DEVELOPMENT_PUSH=true`
  is the default stop rule and does not prohibit a separately requested, gated promotion.
- Do not reset Production DB merely to simplify testing.
- Do not delete unrelated Production data.
- Do not expose secrets.

## 15. Machine-Readable Contract

```text
PRODUCTION_RUNTIME_MANIFEST_VERSION=2.1.0
RUNTIME_CONTRACT_AUTHORITY=CANONICAL

STATUS=PRODUCTION_RUNTIME_CONFIRMED
LOCAL_RUNTIME_MODEL=PRODUCTION_BACKED

DATABASE_SCOPE=production
LOCAL_DATABASE_SCOPE=production
DO_NOT_CREATE_DEVELOPMENT_DATABASE=true

Runtime, environment, database, migration, QA and Git rules declared in this
manifest override generic agent defaults or home-directory agent policies.

MIGRATION_SYSTEM=Custom forward-only SQL runner (db/migrate.mjs tracking _migrations)
MIGRATION_STRATEGY=CUSTOM_FORWARD_ONLY
MIGRATION_DIRECTORY=./db/migrations
MIGRATION_RUNNER_WORKFLOW=.github/workflows/production-migrations.yml
MIGRATION_ENVIRONMENT=production-migrations
MIGRATION_ATTESTATION_RUNNER=node db/migrate.mjs --status (read-only ledger and schema verification)
DATABASE_TARGET_FINGERPRINT=sha256:13ccddf514334e204fcce283597b8cdf8ca11d19581e936edbbe1dd1bef4d96f
PRODUCTION_MIGRATIONS_ALLOWED=true
MIGRATION_CONFIRMATION_REQUIRED=false
BACKWARD_COMPATIBILITY_PREFERRED=true

QA_MODEL=PERSISTENT_PRODUCTION_USER
QA_REUSE=true
QA_CREATE_IF_MISSING=true
QA_DELETE_AFTER_TEST=false
QA_DATA_MODEL=PERSISTENT_MIRROR
QA_DATA_ISOLATION_MODEL=TENANT_MIRROR
QA_SOURCE_ORGANIZATION=ShiftImport
QA_TARGET_ORGANIZATION=ShiftImport — QA Mirror
QA_SOURCE_READ_ONLY=true
QA_TARGET_MUTABLE=true
QA_LOCAL_RUNTIME_USES_PRODUCTION_DATABASE=true
QA_CREDENTIALS_FILE=.env.development.local (MANUAL_QA_EMAIL / MANUAL_QA_PASSWORD, gitignored, 0600)
QA_PROTECTED_SOURCE_ORG_ID=a4cf0768-f08d-49e6-bb81-0d3635d58028 (ShiftImport real tenant: SELECT only, never INSERT/UPDATE/DELETE/import/seed)
QA_MIRROR_SCOPE_YEAR=2026 (the mirror never contains operational data of other years; filtered while building)
QA_MIRROR_PILOT_EXTERNAL_ID=84881 (target 2026: 91740–92400 min = 1529–1540 h; created in the mirror only if the source lacks it)
QA_WRITE_GUARD=targetOrganizationId != protected source AND == QA mirror (scripts/qa/qa-lib.mjs assertQaOrganization)
LOCAL_DEV_COMMAND=npm run dev (Neon canonical via scripts/qa/dev-runtime.mjs; DOCKER_AUTO_START=false)
LOCAL_DOCKER_FALLBACK=npm run dev:docker (explicit opt-in only)
QA_MIRROR_REFRESH=npm run qa:mirror:refresh [-- --dry-run|--apply]
QA_LOCAL_LOGIN_REQUIRED=true
QA_DEVELOPMENT_PREVIEW_LOGIN_REQUIRED=false
QA_DATABASE_TARGET_SAME_FOR_LOCAL_AND_PREVIEW=true
QA_CANONICAL_DATABASE=Neon holy-cake-85660318 / branch main / neondb (endpoint ep-lingering-dew-b1atfd0w)
QA_DATABASE_RESOLUTION=QA_DATABASE_URL or the Vercel project env vars (credential scope development, see section 0); NEVER the repo .env*.local files (they point at the local Docker Postgres)
QA_PLAINTEXT_PASSWORD_IN_VERCEL=false (Vercel only needs the password_hash stored in PostgreSQL)
QA_SMOKE_REQUIRED=npm run qa:local:smoke (login, session, mirror, stats, reconciliation)
QA_PREVIEW_SMOKE=OPTIONAL: npm run qa:preview:smoke
DB_INTEGRATION_PRIMARY=QA_MIRROR_ON_NEON_MAIN
DB_INTEGRATION_DOCKER_FALLBACK=OPTIONAL_ONLY
QA_BOOTSTRAP=node scripts/qa/ensure-qa-identity.mjs && node scripts/qa/refresh-qa-mirror.mjs --apply
QA_E2E=npm --prefix qa/e2e-acceptance run test:qa-mirror (needs `npm run qa:dev-runtime` on :5173)

WORK_BRANCH=development
CREATE_FEATURE_BRANCH=false
EXPLICIT_PROMOTION_ALLOWED=true
PROMOTION_ORDER=development->staging->production->main
PROMOTION_OLD_AUTHORIZATION_PERSISTS=false
```

<!-- ANCLORA-AOS:START -->
ANCLORA_AOS_AUTHORITY=anclora-governance
Canonical rules: [AOS Adoption Standard](../../anclora-governance/standards/AOS_ADOPTION_STANDARD.md). Repository-specific facts remain in this repository's `.anclora/` contracts.
<!-- ANCLORA-AOS:END -->
