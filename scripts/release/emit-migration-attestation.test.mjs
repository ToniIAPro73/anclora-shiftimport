import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  collectDiskMigrations,
  evaluateLedgerRows,
  normalizeShiftImportLedgerRows,
  parseRuntimeContract,
} from './emit-migration-attestation.mjs'

const disk = collectDiskMigrations(process.cwd(), 'db/migrations')
const rows = disk.migrations.map((migration, index) =>
  `${migration.name}.sql\t${migration.sha256}\t2026-11-${String((index % 27) + 1).padStart(2, '0')}T00:00:00Z`,
).join('\n')

test('ShiftImport ledger adapter maps _migrations filenames to promotion migration names', () => {
  const [first] = normalizeShiftImportLedgerRows(rows)
  assert.equal(first.migration_name, disk.names[0])
  assert.equal(first.checksum, disk.migrations[0].sha256)
  assert.equal(first.rolled_back_at, null)
  assert.equal(disk.count, 50)
})

test('ShiftImport attestation rejects a missing migration and a ledger checksum mismatch', () => {
  const normalized = normalizeShiftImportLedgerRows(rows)
  const missing = evaluateLedgerRows(normalized.slice(1), disk.migrations, [], '_migrations')
  assert.equal(missing.status, 'failed')
  assert.equal(missing.pendingCount, 1)

  const corrupt = normalized.map((row, index) => index === 0 ? { ...row, checksum: '0'.repeat(64) } : row)
  const mismatch = evaluateLedgerRows(corrupt, disk.migrations, [], '_migrations')
  assert.equal(mismatch.status, 'failed')
  assert.equal(mismatch.checksumMismatchCount, 1)
})

test('runtime contract declares one consistent protected runner and verified database fingerprint', () => {
  const contract = parseRuntimeContract(readFileSync('.anclora/PRODUCTION_RUNTIME.md', 'utf8'))
  assert.equal(contract.MIGRATION_RUNNER_WORKFLOW, '.github/workflows/production-migrations.yml')
  assert.equal(contract.MIGRATION_ENVIRONMENT, 'production-migrations')
  assert.match(contract.DATABASE_TARGET_FINGERPRINT, /^sha256:[0-9a-f]{64}$/)
})
