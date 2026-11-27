import { existsSync, readFileSync, rmSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { assertQaOrganization, qaLib } from '../helpers/qa-mirror';

test.use({ screenshot: 'off', trace: 'off', video: 'off' });
test.describe.configure({ mode: 'serial' });

const FIXTURE_FILE = '/tmp/shiftimport-owner-fixture.json';
type Fixture = {
  organizationId: string;
  userId: string;
  personId: string;
  employeeId: string;
  areaOneId: string;
  areaTwoId: string;
};
const fixtureAvailable = existsSync(FIXTURE_FILE);
const fixture = fixtureAvailable
  ? JSON.parse(readFileSync(FIXTURE_FILE, 'utf8')) as Fixture
  : { organizationId: '', userId: '', personId: '', employeeId: '', areaOneId: '', areaTwoId: '' };

type QaLibModule = Awaited<ReturnType<typeof qaLib>>;
type QaDb = Awaited<ReturnType<QaLibModule['connect']>>;

async function withDb<T>(fn: (db: QaDb) => Promise<T>): Promise<T> {
  const lib = await qaLib();
  const db = await lib.connect();
  try { return await fn(db); } finally { await db.end(); }
}

let unselectedEmployeesBefore: Array<{ id: string; area_id: string | null }> = [];

test.beforeAll(async () => {
  test.skip(!fixtureAvailable, 'Requires the explicitly provisioned QA OWNER fixture');
  await assertQaOrganization(fixture.organizationId);
  await withDb(async (db) => {
    const state = (await db.query(`
      SELECT m.role, op.id AS person_id, ep.id AS employee_profile_id, ep.employment_status,
        e.status AS employee_status,
        (SELECT count(*) FROM areas WHERE organization_id = $1 AND id = ANY($4::uuid[]) AND active) AS area_count
      FROM memberships m
      JOIN organization_people op ON op.organization_id = m.organization_id AND op.user_id = m.user_id
      JOIN employee_profiles ep ON ep.organization_id = op.organization_id AND ep.organization_person_id = op.id
      JOIN employees e ON e.organization_id = m.organization_id AND e.id = ep.id AND e.user_id = m.user_id
      WHERE m.organization_id = $1 AND m.user_id = $2 AND e.id = $3
    `, [fixture.organizationId, fixture.userId, fixture.employeeId, [fixture.areaOneId, fixture.areaTwoId]])).rows[0];
    expect(state).toMatchObject({
      role: 'OWNER', person_id: fixture.personId, employee_profile_id: fixture.employeeId,
      employment_status: 'ACTIVE', employee_status: 'active', area_count: '2',
    });
    unselectedEmployeesBefore = (await db.query(`
      SELECT id, area_id FROM employees WHERE organization_id = $1 AND id <> $2 ORDER BY id
    `, [fixture.organizationId, fixture.employeeId])).rows;
  });
});

test.afterAll(async () => {
  if (!fixtureAvailable) return;
  await withDb(async (db) => {
    const lib = await qaLib();
    await lib.assertQaOrganization(db, fixture.organizationId);
    await db.query('BEGIN');
    try {
      const membership = (await db.query(`
        SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2 FOR UPDATE
      `, [fixture.organizationId, fixture.userId])).rows[0];
      if (membership?.role !== 'OWNER') throw new Error('QA OWNER role changed unexpectedly; cleanup stopped');
      await db.query(`
        DELETE FROM organization_audit_events
        WHERE organization_id = $1 AND actor_user_id = $2 AND event_type = 'ASSIGNMENT_UPDATED'
          AND target_type = 'AREA' AND target_id = $3
          AND metadata->>'action' = 'BULK_MOVE_EMPLOYEES'
          AND metadata->'employeeIds' ? $4
      `, [fixture.organizationId, fixture.userId, fixture.areaOneId, fixture.employeeId]);
      await db.query(`
        DELETE FROM operational_assignments
        WHERE organization_id = $1 AND assignment_type = 'EMPLOYEE_AREA' AND subject_id = $2
      `, [fixture.organizationId, fixture.employeeId]);
      await db.query(`
        UPDATE memberships SET role = 'ADMIN', scoped_area_id = NULL, planner_scope_type = NULL
        WHERE organization_id = $1 AND user_id = $2 AND role = 'OWNER'
      `, [fixture.organizationId, fixture.userId]);
      await db.query(`DELETE FROM employees WHERE id = $1 AND organization_id = $2 AND user_id = $3`, [fixture.employeeId, fixture.organizationId, fixture.userId]);
      await db.query(`DELETE FROM organization_people WHERE id = $1 AND organization_id = $2 AND user_id = $3`, [fixture.personId, fixture.organizationId, fixture.userId]);
      await db.query(`DELETE FROM areas WHERE organization_id = $1 AND id = ANY($2::uuid[])`, [fixture.organizationId, [fixture.areaOneId, fixture.areaTwoId]]);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
    const clean = (await db.query(`
      SELECT m.role,
        (SELECT count(*) FROM employees WHERE organization_id = $1 AND user_id = $2) AS employees,
        (SELECT count(*) FROM organization_people WHERE organization_id = $1 AND user_id = $2) AS people,
        (SELECT count(*) FROM areas WHERE organization_id = $1 AND id = ANY($3::uuid[])) AS areas
      FROM memberships m WHERE m.organization_id = $1 AND m.user_id = $2
    `, [fixture.organizationId, fixture.userId, [fixture.areaOneId, fixture.areaTwoId]])).rows[0];
    expect(clean).toMatchObject({ role: 'ADMIN', employees: '0', people: '0', areas: '0' });
  });
  rmSync(FIXTURE_FILE, { force: true });
});

test('persistent QA OWNER can bulk-assign their employee to an area', async ({ page }) => {
  test.setTimeout(90_000);
  test.skip(!fixtureAvailable, 'Requires the explicitly provisioned QA OWNER fixture');
  await page.goto('/app', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('sidebar-team')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('sidebar-team').click();
  await expect(page.getByTestId('equipo-modal')).toBeVisible();
  await page.getByTestId('tab-assignments').click();
  await page.getByTestId('bulk-employees-table').getByTestId(`select-emp-${fixture.employeeId}`).check();
  await page.getByTestId('bulk-target-area-select').selectOption(fixture.areaOneId);
  await page.getByTestId('bulk-effective-date-input').fill(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date()));

  const [response] = await Promise.all([
    page.waitForResponse((res) => new URL(res.url()).pathname === '/api/assignments/bulk-move'
      && res.request().method() === 'POST', { timeout: 40_000 }),
    page.getByTestId('apply-bulk-move-button').click(),
  ]);
  expect(await response.request().headerValue('x-organization-id')).toBe(fixture.organizationId);
  expect(response.status()).toBe(200);
  await expect(page.getByTestId('bulk-success-message')).toBeVisible();

  await withDb(async (db) => {
    const persisted = (await db.query(`
      SELECT e.area_id, m.role, cea.area_id AS temporal_area
      FROM employees e
      JOIN memberships m ON m.user_id = e.user_id AND m.organization_id = e.organization_id
      LEFT JOIN current_employee_areas cea ON cea.employee_profile_id = e.id AND cea.organization_id = e.organization_id
      WHERE e.organization_id = $1 AND e.id = $2
    `, [fixture.organizationId, fixture.employeeId])).rows[0];
    expect(persisted).toEqual({ area_id: fixture.areaOneId, role: 'OWNER', temporal_area: fixture.areaOneId });
    const after = (await db.query(`
      SELECT id, area_id FROM employees WHERE organization_id = $1 AND id <> $2 ORDER BY id
    `, [fixture.organizationId, fixture.employeeId])).rows;
    expect(after).toEqual(unselectedEmployeesBefore);
  });
});
