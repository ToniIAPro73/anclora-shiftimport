import { describe, expect, it } from 'vitest'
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

describe('ShiftImport migration attestation adapter', () => {
  it('maps _migrations filenames to promotion migration names', () => {
    const [first] = normalizeShiftImportLedgerRows(rows)
    expect(first.migration_name).toBe(disk.names[0])
    expect(first.checksum).toBe(disk.migrations[0].sha256)
    expect(first.rolled_back_at).toBeNull()
    expect(disk.count).toBe(50)
  })

  it('rejects a missing migration and a ledger checksum mismatch', () => {
    const normalized = normalizeShiftImportLedgerRows(rows)
    const missing = evaluateLedgerRows(normalized.slice(1), disk.migrations, [], '_migrations')
    expect(missing.status).toBe('failed')
    expect(missing.pendingCount).toBe(1)

    const corrupt = normalized.map((row, index) => index === 0 ? { ...row, checksum: '0'.repeat(64) } : row)
    const mismatch = evaluateLedgerRows(corrupt, disk.migrations, [], '_migrations')
    expect(mismatch.status).toBe('failed')
    expect(mismatch.checksumMismatchCount).toBe(1)
  })

  it('declares one consistent protected runner and verified database fingerprint', () => {
    const contract = parseRuntimeContract(readFileSync('.anclora/PRODUCTION_RUNTIME.md', 'utf8'))
    expect(contract.MIGRATION_RUNNER_WORKFLOW).toBe('.github/workflows/production-migrations.yml')
    expect(contract.MIGRATION_ENVIRONMENT).toBe('production-migrations')
    expect(contract.DATABASE_TARGET_FINGERPRINT).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})
