#!/usr/bin/env node
/**
 * R4 remediation, one-off and authorized: removes ONLY the ADMIN membership of the QA principal in the protected
 * organization. Nothing else is written: audit events, notifications, sessions, users and every other row stay as
 * they are. Plan by default; `--apply` deletes the single membership row inside a transaction after verifying
 * that nothing else depends on it, and verifies the outcome before committing.
 */
import { connect, PROTECTED_SOURCE_ORG_ID, QA_IDENTITY } from '../../scripts/qa/qa-lib.mjs';

const apply = process.argv.includes('--apply');
const client = await connect();
const rows = async (text, params = []) => (await client.query(text, params)).rows;
const one = async (text, params = []) => (await rows(text, params))[0];

async function snapshot(userId) {
  return {
    audit: (await one('SELECT count(*)::int n FROM organization_audit_events WHERE organization_id = $1', [PROTECTED_SOURCE_ORG_ID])).n,
    auditByQa: (await one('SELECT count(*)::int n FROM organization_audit_events WHERE organization_id = $1 AND actor_user_id = $2', [PROTECTED_SOURCE_ORG_ID, userId])).n,
    notifications: (await one('SELECT count(*)::int n FROM notifications WHERE user_id = $1', [userId])).n,
    memberships: (await one('SELECT count(*)::int n FROM memberships WHERE organization_id = $1', [PROTECTED_SOURCE_ORG_ID])).n,
    otherMemberships: (await one('SELECT count(*)::int n FROM memberships WHERE user_id = $1 AND organization_id <> $2', [userId, PROTECTED_SOURCE_ORG_ID])).n,
    users: (await one('SELECT count(*)::int n FROM users')).n,
  };
}

try {
  const user = await one('SELECT id FROM users WHERE lower(email) = $1', [QA_IDENTITY]);
  if (!user) throw new Error('QA principal not found');
  const membership = await one('SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2', [PROTECTED_SOURCE_ORG_ID, user.id]);
  if (!membership) { console.log('no membership of the QA principal in the protected organization — nothing to do'); process.exit(0); }
  if (membership.role !== 'ADMIN') throw new Error(`Refusing: membership role is ${membership.role}, expected ADMIN`);

  const dependencies = {
    employeesLinked: (await one('SELECT count(*)::int n FROM employees WHERE organization_id = $1 AND user_id = $2', [PROTECTED_SOURCE_ORG_ID, user.id])).n,
    peopleInOrg: (await one('SELECT count(*)::int n FROM organization_people WHERE organization_id = $1 AND user_id = $2', [PROTECTED_SOURCE_ORG_ID, user.id])).n,
    plannerAssignments: (await one('SELECT count(*)::int n FROM operational_assignments WHERE organization_id = $1 AND subject_id = $2', [PROTECTED_SOURCE_ORG_ID, user.id])).n,
    pendingInvitationsByQa: (await one(`SELECT count(*)::int n FROM user_access_invitations WHERE organization_id = $1 AND invited_by_user_id = $2 AND status = 'PENDING'`, [PROTECTED_SOURCE_ORG_ID, user.id])).n,
  };
  const remaining = await rows(`SELECT role, count(*)::int n FROM memberships WHERE organization_id = $1 AND user_id <> $2 GROUP BY role`, [PROTECTED_SOURCE_ORG_ID, user.id]);
  const owners = remaining.find((r) => r.role === 'OWNER')?.n ?? 0;
  const admins = remaining.find((r) => r.role === 'ADMIN')?.n ?? 0;
  const before = await snapshot(user.id);
  console.log('dependencies:', JSON.stringify(dependencies));
  console.log(`organization keeps after removal: OWNER ${owners}, ADMIN ${admins}`);
  console.log('before:', JSON.stringify(before));
  if (Object.values(dependencies).some((n) => n > 0)) throw new Error('Refusing: other rows depend on this membership');
  if (owners < 1) throw new Error('Refusing: the organization would be left without an OWNER');
  if (!apply) { console.log('plan only: re-run with --apply to delete the single membership row'); process.exit(0); }

  await client.query('BEGIN');
  const deleted = await rows('DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2 AND role = $3 RETURNING user_id', [PROTECTED_SOURCE_ORG_ID, user.id, 'ADMIN']);
  if (deleted.length !== 1) throw new Error(`Expected to delete exactly 1 row, got ${deleted.length}`);
  const after = await snapshot(user.id);
  const expected = { ...before, memberships: before.memberships - 1 };
  if (JSON.stringify(after) !== JSON.stringify(expected)) throw new Error(`Post-check mismatch: ${JSON.stringify(after)}`);
  await client.query('COMMIT');
  console.log('applied: removed 1 membership; after:', JSON.stringify(after));
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(`aborted: ${error.message}`);
  process.exitCode = 1;
} finally { await client.end(); }
