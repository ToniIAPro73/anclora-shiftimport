#!/usr/bin/env node
/**
 * Idempotent permanent QA fixture: a SYNTHETIC organization ("ShiftImport — QA Synthetic") used to validate
 * organization switching and data / permission isolation. It is created from nothing — never copied from a real
 * tenant — and only synthetic (@anclora.test) accounts may ever belong to it.
 * Plan by default; `--apply` writes in one transaction and verifies the result.
 */
import { connect, QA_IDENTITY, PROTECTED_SOURCE_ORG_ID, QA_DOMAIN, QA_SYNTHETIC_NAME_SUFFIX } from '../../scripts/qa/qa-lib.mjs';

export const SYNTHETIC_ORG_NAME = `ShiftImport${QA_SYNTHETIC_NAME_SUFFIX}`;
const apply = process.argv.includes('--apply');
const client = await connect();
const rows = async (text, params = []) => (await client.query(text, params)).rows;
try {
  const user = (await rows('SELECT id FROM users WHERE lower(email) = $1', [QA_IDENTITY]))[0];
  if (!user) throw new Error('QA principal not found');
  if (!QA_IDENTITY.endsWith(QA_DOMAIN)) throw new Error('QA principal is not synthetic');
  const existing = await rows('SELECT id FROM organizations WHERE name = $1', [SYNTHETIC_ORG_NAME]);
  if (existing.length > 1) throw new Error('More than one synthetic organization with this name');
  let orgId = existing[0]?.id ?? null;
  if (orgId === PROTECTED_SOURCE_ORG_ID) throw new Error('Refusing: protected organization');
  const state = orgId ? {
    members: await rows(`SELECT lower(u.email) email, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.organization_id = $1`, [orgId]),
    person: (await rows(`SELECT id, status FROM organization_people WHERE organization_id = $1 AND user_id = $2`, [orgId, user.id]))[0] ?? null,
  } : { members: [], person: null };
  const foreign = state.members.filter((m) => !m.email.endsWith(QA_DOMAIN));
  if (foreign.length) throw new Error(`Refusing: ${foreign.length} non-synthetic member(s) in the synthetic organization`);
  const periodOk = state.person ? (await rows(
    `SELECT 1 FROM person_role_periods WHERE organization_person_id = $1 AND role = 'ADMIN' AND valid_from <= CURRENT_DATE AND (valid_to IS NULL OR valid_to >= CURRENT_DATE)`,
    [state.person.id])).length > 0 : false;
  const adminOk = state.members.some((m) => m.email === QA_IDENTITY && m.role === 'ADMIN');
  console.log(`organization: ${orgId ? `${SYNTHETIC_ORG_NAME} (${orgId})` : 'missing'} | admin membership: ${adminOk ? 'ok' : 'missing'} | person: ${state.person?.status ?? 'missing'} | ADMIN period: ${periodOk ? 'ok' : 'missing'}`);
  if (orgId && adminOk && state.person?.status === 'ACTIVE' && periodOk) { console.log('fixture already in place — nothing to do'); process.exit(0); }
  if (!apply) { console.log('plan only: re-run with --apply'); process.exit(0); }

  await client.query('BEGIN');
  if (!orgId) orgId = (await rows(`INSERT INTO organizations (name, type, plan) VALUES ($1, 'company', 'team') RETURNING id`, [SYNTHETIC_ORG_NAME]))[0].id;
  if (orgId === PROTECTED_SOURCE_ORG_ID) throw new Error('Refusing: protected organization');
  await client.query(`INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, 'ADMIN') ON CONFLICT (user_id, organization_id) DO UPDATE SET role = 'ADMIN'`, [user.id, orgId]);
  let personId = state.person?.id;
  if (!personId) personId = (await rows(`INSERT INTO organization_people (organization_id, user_id, status) VALUES ($1, $2, 'ACTIVE') RETURNING id`, [orgId, user.id]))[0].id;
  else if (state.person.status !== 'ACTIVE') await client.query(`UPDATE organization_people SET status = 'ACTIVE', updated_at = now() WHERE id = $1 AND organization_id = $2`, [personId, orgId]);
  if (!periodOk) await client.query(`INSERT INTO person_role_periods (organization_id, organization_person_id, role, valid_from, valid_to, source) VALUES ($1, $2, 'ADMIN', CURRENT_DATE - 1, NULL, 'QA_FIXTURE')`, [orgId, personId]);
  const outsiders = await rows(`SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.organization_id = $1 AND lower(u.email) NOT LIKE $2`, [orgId, `%${QA_DOMAIN}`]);
  if (outsiders.length) throw new Error('Post-check failed: non-synthetic member present');
  await client.query('COMMIT');
  console.log(`applied: ${SYNTHETIC_ORG_NAME} (${orgId})`);
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(`aborted: ${error.message}`);
  process.exitCode = 1;
} finally { await client.end(); }
