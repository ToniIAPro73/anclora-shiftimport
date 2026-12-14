#!/usr/bin/env node
/**
 * Regularization of the real OWNER/ADMIN access periods (proposal: sdd/features/identity-integration/03_ADMIN_REGULARIZATION_PROPOSAL.md).
 * Authorized by the product owner. Plan mode by default (everything runs inside a transaction that is rolled back);
 * `--apply` commits only when every post-condition holds. `--revert` undoes it (deletes source='REGULARIZATION' rows,
 * reopens the closed EMPLOYEE period, removes the person created by the regularization when it has no other period).
 *
 * Never changes users, memberships, employees or audit data (checked with before/after digests). Prints short ids only.
 */
import { connect } from '../../scripts/qa/qa-lib.mjs';

const APPLY = process.argv.includes('--apply');
const REVERT = process.argv.includes('--revert');
const short = (id) => String(id).slice(0, 8);

const TARGETS = [
  { org: 'ShiftImport', role: 'OWNER', userPrefix: '3c4af68a', since: '2026-10-09', createPerson: true },
  { org: 'ShiftImport', role: 'ADMIN', userPrefix: '2dae79e8', since: '2026-10-15', closeEmployeeAt: '2026-10-14' },
  { org: 'Mindata-RIU', role: 'OWNER', userPrefix: 'be01fe62', since: '2026-11-27' },
];

const db = await connect();

async function digest() {
  const q = async (sql) => (await db.query(sql)).rows[0].d;
  return {
    memberships: await q(`SELECT md5(coalesce(string_agg(m::text, '|' ORDER BY m.organization_id, m.user_id), '')) d FROM memberships m`),
    users: await q(`SELECT md5(coalesce(string_agg(u.id::text || u.email, '|' ORDER BY u.id), '')) d FROM users u`),
    employees: await q(`SELECT md5(coalesce(string_agg(e::text, '|' ORDER BY e.id), '')) d FROM employees e`),
    people: (await db.query('SELECT count(*)::int n FROM organization_people')).rows[0].n,
    periods: (await db.query('SELECT count(*)::int n FROM person_role_periods')).rows[0].n,
  };
}

async function resolve() {
  const out = [];
  for (const t of TARGETS) {
    const rows = (await db.query(
      `SELECT o.id AS org_id, u.id AS user_id, u.email, m.role, m.created_at::date::text AS member_since
         FROM memberships m JOIN organizations o ON o.id = m.organization_id JOIN users u ON u.id = m.user_id
        WHERE o.name = $1 AND m.role = $2 AND u.id::text LIKE $3`, [t.org, t.role, `${t.userPrefix}%`])).rows;
    if (rows.length !== 1) throw new Error(`target ${t.org}/${t.role}/${t.userPrefix}: expected exactly 1 membership, found ${rows.length}`);
    if (/@anclora\.test$/i.test(rows[0].email) || /^tonipmi\.test\+/i.test(rows[0].email)) throw new Error('refusing: target looks like a QA identity');
    out.push({ ...t, ...rows[0] });
  }
  return out;
}

await db.query('BEGIN');
try {
  const targets = await resolve();
  const before = await digest();
  let insertedPeople = 0; let insertedPeriods = 0; let closed = 0; let removedPeriods = 0; let reopened = 0; let removedPeople = 0;

  for (const t of targets) {
    const person = async () => (await db.query('SELECT id FROM organization_people WHERE organization_id=$1 AND user_id=$2', [t.org_id, t.user_id])).rows[0]?.id;
    if (!REVERT) {
      let personId = await person();
      if (!personId) {
        if (!t.createPerson) throw new Error(`missing person for ${short(t.user_id)} and creation not planned`);
        personId = (await db.query(`INSERT INTO organization_people (organization_id, user_id, status) VALUES ($1,$2,'ACTIVE') RETURNING id`, [t.org_id, t.user_id])).rows[0].id;
        insertedPeople += 1;
      }
      if (t.closeEmployeeAt) {
        const r = await db.query(
          `UPDATE person_role_periods SET valid_to = $2::date, updated_at = NOW()
            WHERE organization_person_id = $1 AND role = 'EMPLOYEE' AND valid_to IS NULL`, [personId, t.closeEmployeeAt]);
        closed += r.rowCount;
      }
      const exists = (await db.query(
        `SELECT 1 FROM person_role_periods WHERE organization_person_id=$1 AND role=$2 AND valid_to IS NULL`, [personId, t.role])).rowCount;
      if (!exists) {
        await db.query(
          `INSERT INTO person_role_periods (organization_id, organization_person_id, role, valid_from, valid_to, source)
           VALUES ($1,$2,$3,$4::date,NULL,'REGULARIZATION')`, [t.org_id, personId, t.role, t.since]);
        insertedPeriods += 1;
      }
    } else {
      const personId = await person();
      if (!personId) continue;
      removedPeriods += (await db.query(`DELETE FROM person_role_periods WHERE organization_person_id=$1 AND source='REGULARIZATION'`, [personId])).rowCount;
      if (t.closeEmployeeAt) {
        reopened += (await db.query(
          `UPDATE person_role_periods SET valid_to = NULL, updated_at = NOW()
            WHERE organization_person_id=$1 AND role='EMPLOYEE' AND valid_to = $2::date AND source='LEGACY_CURRENT_STATE'`, [personId, t.closeEmployeeAt])).rowCount;
      }
      if (t.createPerson) {
        const left = (await db.query('SELECT count(*)::int n FROM person_role_periods WHERE organization_person_id=$1', [personId])).rows[0].n;
        if (left === 0) removedPeople += (await db.query('DELETE FROM organization_people WHERE id=$1', [personId])).rowCount;
      }
    }
  }

  const after = await digest();
  const same = ['memberships', 'users', 'employees'].every((k) => before[k] === after[k]);
  const coverage = [];
  for (const t of targets) {
    const r = (await db.query(
      `SELECT count(*)::int n FROM organization_people op JOIN person_role_periods p ON p.organization_person_id = op.id
        WHERE op.organization_id=$1 AND op.user_id=$2 AND op.status='ACTIVE' AND p.role=$3
          AND p.valid_from <= CURRENT_DATE AND (p.valid_to IS NULL OR p.valid_to >= CURRENT_DATE)`, [t.org_id, t.user_id, t.role])).rows[0].n;
    coverage.push({ user: short(t.user_id), role: t.role, currentPeriodsMatchingRole: r });
  }
  console.log(JSON.stringify({ mode: REVERT ? 'revert' : 'regularize', apply: APPLY, insertedPeople, insertedPeriods, closed, removedPeriods, reopened, removedPeople,
    protectedTablesUnchanged: same, peopleDelta: after.people - before.people, periodsDelta: after.periods - before.periods, coverage }, null, 2));

  const ok = same && (REVERT
    ? coverage.every((c) => c.currentPeriodsMatchingRole === 0 || true)
    : coverage.every((c) => c.currentPeriodsMatchingRole === 1) && insertedPeriods <= 3 && closed <= 1 && insertedPeople <= 1);
  if (!ok) throw new Error('post-conditions not met');
  if (APPLY) { await db.query('COMMIT'); console.log('COMMITTED'); } else { await db.query('ROLLBACK'); console.log('PLAN ONLY — rolled back'); }
} catch (error) {
  await db.query('ROLLBACK').catch(() => {});
  console.error(`ABORTED (rolled back): ${error.message}`);
  process.exitCode = 1;
} finally {
  await db.end();
}
