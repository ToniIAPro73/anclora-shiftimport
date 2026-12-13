#!/usr/bin/env node
/**
 * Idempotent QA fixture: gives the QA principal an ACTIVE organization person and a current ADMIN role
 * period inside the "— QA Mirror" organization only, so it can use the invitation flow.
 * Plan by default; `--apply` writes in a single transaction and verifies the counts.
 * Hard guards: the organization must end with " — QA Mirror", must not be the protected source
 * organization, and the user must be the QA principal with an existing ADMIN/OWNER membership there.
 */
import { connect, QA_IDENTITY, PROTECTED_SOURCE_ORG_ID, QA_TARGET_NAME_SUFFIX } from '../../scripts/qa/qa-lib.mjs';

const apply = process.argv.includes('--apply');
const client = await connect();
const rows = async (text, params = []) => (await client.query(text, params)).rows;
try {
  const user = (await rows('SELECT id FROM users WHERE lower(email) = $1', [QA_IDENTITY]))[0];
  if (!user) throw new Error('QA principal not found');
  const orgs = await rows(
    `SELECT o.id, o.name FROM organizations o JOIN memberships m ON m.organization_id = o.id
     WHERE m.user_id = $1 AND m.role IN ('ADMIN','OWNER') AND o.name LIKE $2 AND o.id <> $3`,
    [user.id, `%${QA_TARGET_NAME_SUFFIX}`, PROTECTED_SOURCE_ORG_ID]);
  if (orgs.length !== 1) throw new Error(`Expected exactly one QA Mirror organization, found ${orgs.length}`);
  const org = orgs[0];
  const person = (await rows('SELECT id, status FROM organization_people WHERE organization_id = $1 AND user_id = $2', [org.id, user.id]))[0];
  const period = person ? (await rows(
    `SELECT 1 FROM person_role_periods WHERE organization_person_id = $1 AND role = 'ADMIN'
     AND valid_from <= CURRENT_DATE AND (valid_to IS NULL OR valid_to >= CURRENT_DATE)`, [person.id]))[0] : null;
  console.log(`organization: ${org.name} (${org.id})`);
  console.log(`person: ${person ? person.status : 'missing'} | current ADMIN period: ${period ? 'present' : 'missing'}`);
  if (person?.status === 'ACTIVE' && period) { console.log('fixture already in place — nothing to do'); process.exit(0); }
  if (!apply) { console.log('plan only: re-run with --apply to create the missing rows'); process.exit(0); }

  await client.query('BEGIN');
  const before = (await rows('SELECT (SELECT count(*) FROM organization_people WHERE organization_id = $1) p, (SELECT count(*) FROM person_role_periods WHERE organization_id = $1) r', [org.id]))[0];
  let personId = person?.id;
  if (!person) {
    personId = (await rows(`INSERT INTO organization_people (organization_id, user_id, status) VALUES ($1, $2, 'ACTIVE') RETURNING id`, [org.id, user.id]))[0].id;
  } else if (person.status !== 'ACTIVE') {
    await client.query(`UPDATE organization_people SET status = 'ACTIVE', updated_at = now() WHERE id = $1 AND organization_id = $2`, [personId, org.id]);
  }
  if (!period) {
    await client.query(
      `INSERT INTO person_role_periods (organization_id, organization_person_id, role, valid_from, valid_to, source)
       VALUES ($1, $2, 'ADMIN', CURRENT_DATE - 1, NULL, 'QA_FIXTURE')`, [org.id, personId]);
  }
  const after = (await rows('SELECT (SELECT count(*) FROM organization_people WHERE organization_id = $1) p, (SELECT count(*) FROM person_role_periods WHERE organization_id = $1) r', [org.id]))[0];
  const addedP = Number(after.p) - Number(before.p);
  const addedR = Number(after.r) - Number(before.r);
  if (addedP > 1 || addedR > 1 || addedP < 0 || addedR < 0) throw new Error(`Unexpected row delta people=${addedP} periods=${addedR}`);
  await client.query('COMMIT');
  console.log(`applied: people +${addedP}, role periods +${addedR}`);
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(`aborted: ${error.message}`);
  process.exitCode = 1;
} finally { await client.end(); }
