/**
 * Keeps the temporal access model coherent with `memberships`.
 *
 * A member who can act in an organization needs (1) an ACTIVE `organization_people` row and (2) a
 * `person_role_periods` row covering today whose role equals the membership role. The invitation flow, ownership
 * transfers and the "who may invite" rule all read that model, but organizations created by onboarding, members
 * added directly, bulk imports and role changes only ever wrote `memberships`.
 *
 * `accessSyncQueries` returns idempotent statements derived entirely from the membership row, so running them
 * again changes nothing. It never changes `memberships`, user ids, roles or permissions: it only records them in
 * the temporal model. Statements run in order inside one transaction.
 */
export function accessSyncQueries(tag, { organizationId, userId }) {
  return [
    // 1) Person for a member that has none (an existing person - e.g. one linked to an employee - is reused).
    tag`
      INSERT INTO organization_people (organization_id, user_id, status)
      SELECT m.organization_id, m.user_id, 'ACTIVE'
      FROM memberships m
      WHERE m.organization_id = ${organizationId} AND m.user_id = ${userId}
        AND NOT EXISTS (
          SELECT 1 FROM organization_people op
          WHERE op.organization_id = m.organization_id AND op.user_id = m.user_id
        )
    `,
    // 2) A period that starts today with another role is a same-day correction: fix it in place.
    tag`
      UPDATE person_role_periods prp
      SET role = m.role, updated_at = NOW()
      FROM memberships m
      JOIN organization_people op ON op.organization_id = m.organization_id AND op.user_id = m.user_id
      WHERE m.organization_id = ${organizationId} AND m.user_id = ${userId}
        AND prp.organization_id = m.organization_id AND prp.organization_person_id = op.id
        AND prp.valid_from = CURRENT_DATE
        AND (prp.valid_to IS NULL OR prp.valid_to >= CURRENT_DATE)
        AND prp.role <> m.role
    `,
    // 3) An older period with another role ends yesterday.
    tag`
      UPDATE person_role_periods prp
      SET valid_to = CURRENT_DATE - 1, updated_at = NOW()
      FROM memberships m
      JOIN organization_people op ON op.organization_id = m.organization_id AND op.user_id = m.user_id
      WHERE m.organization_id = ${organizationId} AND m.user_id = ${userId}
        AND prp.organization_id = m.organization_id AND prp.organization_person_id = op.id
        AND prp.valid_from < CURRENT_DATE
        AND (prp.valid_to IS NULL OR prp.valid_to >= CURRENT_DATE)
        AND prp.role <> m.role
    `,
    // 4) Open a period for the current role when nothing covers today.
    tag`
      INSERT INTO person_role_periods (organization_id, organization_person_id, role, valid_from, valid_to, source)
      SELECT m.organization_id, op.id, m.role, CURRENT_DATE, NULL, 'ACCESS_SYNC'
      FROM memberships m
      JOIN organization_people op ON op.organization_id = m.organization_id AND op.user_id = m.user_id
      WHERE m.organization_id = ${organizationId} AND m.user_id = ${userId}
        AND NOT EXISTS (
          SELECT 1 FROM person_role_periods prp
          WHERE prp.organization_id = m.organization_id AND prp.organization_person_id = op.id
            AND prp.valid_from <= CURRENT_DATE AND (prp.valid_to IS NULL OR prp.valid_to >= CURRENT_DATE)
        )
    `,
  ];
}

/** Runs the synchronisation for one member atomically (or sequentially on a driver without transactions). */
export async function syncAccessPeriod(sql, organizationId, userId) {
  if (typeof sql.transaction === 'function') {
    await sql.transaction((txn) => accessSyncQueries(txn, { organizationId, userId }));
    return;
  }
  for (const query of accessSyncQueries(sql, { organizationId, userId })) await query;
}
