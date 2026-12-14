#!/usr/bin/env node
/**
 * Removes a TEMPORARY QA organization created by a validation run (never a real or permanent fixture org) and,
 * optionally, throw-away QA users that end up with no memberships. Plan mode by default; `--apply` commits.
 *
 * Usage: node qa/identity-e2e/retire-qa-temp-org.mjs --org "QA Onboarding C (temporal)" [--drop-user alias@gmail.com ...] [--apply]
 * Guards: exact organization name must end with "(temporal)"; every member must be a QA alias (tonipmi.test+…) or @anclora.test;
 * the protected real org and the permanent fixtures (QA Mirror / QA Synthetic) can never match. Users are dropped only when
 * they are QA aliases with zero memberships left.
 */
import { connect, PROTECTED_SOURCE_ORG_ID } from '../../scripts/qa/qa-lib.mjs';

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const orgName = args[args.indexOf('--org') + 1];
const dropUsers = args.flatMap((a, i) => (args[i - 1] === '--drop-user' ? [a.toLowerCase()] : []));
if (!orgName || !/\(temporal\)$/.test(orgName)) throw new Error('--org must name a "(temporal)" QA organization');

const db = await connect();
const isQa = (email) => /@anclora\.test$/i.test(email) || /^tonipmi\.test\+/i.test(email);
await db.query('BEGIN');
try {
  const orgs = (await db.query('SELECT id, name FROM organizations WHERE name = $1', [orgName])).rows;
  if (orgs.length !== 1) throw new Error(`expected exactly one organization named "${orgName}", found ${orgs.length}`);
  const org = orgs[0];
  if (org.id === PROTECTED_SOURCE_ORG_ID || /QA (Mirror|Synthetic)$/.test(org.name)) throw new Error('refusing: protected or permanent fixture organization');
  const members = (await db.query('SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.organization_id = $1', [org.id])).rows;
  if (members.some((m) => !isQa(m.email))) throw new Error('refusing: the organization has a non-QA member');

  const tables = (await db.query(
    `SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND c.column_name = 'organization_id' AND t.table_type = 'BASE TABLE'`)).rows.map((r) => r.table_name);
  const deleted = {};
  let pending = tables.filter((t) => t !== 'organizations');
  for (let pass = 0; pass < 8 && pending.length; pass += 1) {
    const next = [];
    for (const table of pending) {
      await db.query('SAVEPOINT s');
      try {
        const r = await db.query(`DELETE FROM "${table}" WHERE organization_id = $1`, [org.id]);
        deleted[table] = (deleted[table] ?? 0) + r.rowCount;
        await db.query('RELEASE SAVEPOINT s');
      } catch (error) {
        await db.query('ROLLBACK TO SAVEPOINT s');
        if (error.code !== '23503') throw error; // FK still referenced by another table: retry next pass
        next.push(table);
      }
    }
    pending = next;
  }
  if (pending.length) throw new Error(`could not delete dependents of: ${pending.join(', ')}`);
  const removedOrg = (await db.query('DELETE FROM organizations WHERE id = $1', [org.id])).rowCount;

  const droppedUsers = [];
  for (const email of dropUsers) {
    if (!isQa(email)) throw new Error('refusing to drop a non-QA user');
    const u = (await db.query('SELECT id FROM users WHERE lower(email) = $1', [email])).rows[0];
    if (!u) continue;
    const left = (await db.query('SELECT count(*)::int n FROM memberships WHERE user_id = $1', [u.id])).rows[0].n;
    if (left !== 0) throw new Error('refusing: user still has memberships');
    await db.query('DELETE FROM users WHERE id = $1', [u.id]);
    droppedUsers.push(String(u.id).slice(0, 8));
  }
  const dependents = Object.fromEntries(Object.entries(deleted).filter(([, n]) => n > 0));
  console.log(JSON.stringify({ apply: APPLY, organization: String(org.id).slice(0, 8), removedOrg, dependents, droppedUsers }, null, 2));
  if (APPLY) { await db.query('COMMIT'); console.log('COMMITTED'); } else { await db.query('ROLLBACK'); console.log('PLAN ONLY — rolled back'); }
} catch (error) {
  await db.query('ROLLBACK').catch(() => {});
  console.error(`ABORTED (rolled back): ${error.message}`);
  process.exitCode = 1;
} finally {
  await db.end();
}
