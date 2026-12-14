import { createHash, randomBytes } from 'node:crypto';
import { createTaggedSql } from '../../db/connection.mjs';

export const SESSION_COOKIE = 'anclora_session';
const SESSION_TTL_DAYS = 30;

let cachedSql = null;

export function getSql() {
  if (cachedSql) {
    return cachedSql;
  }
  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
  if (!connectionString) {
    throw new Error('DATABASE_URL is not configured');
  }
  cachedSql = createTaggedSql(connectionString);
  return cachedSql;
}

export const hashToken = (token) => createHash('sha256').update(token).digest('hex');

export function parseSessionToken(req) {
  const header = String(req.headers?.cookie ?? '');
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === SESSION_COOKIE) {
      return decodeURIComponent(rest.join('='));
    }
  }
  return null;
}

export function sessionCookieHeader(req, token, expiresAt) {
  const secure = req.headers?.['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secure}; Expires=${expiresAt.toUTCString()}`;
}

export function clearSessionCookieHeader(req) {
  const secure = req.headers?.['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax${secure}; Expires=${new Date(0).toUTCString()}`;
}

export async function createSession(sql, userId) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
  await sql`
    INSERT INTO sessions (token_hash, user_id, expires_at)
    VALUES (${hashToken(token)}, ${userId}, ${expiresAt.toISOString()})
  `;
  return { token, expiresAt };
}

export async function destroySession(sql, token) {
  if (!token) {
    return;
  }
  await sql`DELETE FROM sessions WHERE token_hash = ${hashToken(token)}`;
}

/** Fase 1.2D.3: password reset invalidates every active session for the
 * user, not just the one the request happened to arrive on. */
export async function destroyAllSessions(sql, userId) {
  await sql`DELETE FROM sessions WHERE user_id = ${userId}`;
}

/**
 * Resolves the request security context. NEVER trusts client-sent ids:
 * organization comes from the session's memberships, employees come from the
 * organization itself.
 *
 * Returns null when unauthenticated. Shape:
 * { user, organizationId, role, plan, employeeId, memberships }
 * - plan: the active organization's commercial plan (null without active org).
 * - employeeId: the Employee linked to this user inside the active org, when
 *   one exists. EMPLOYEE-role requests are always forced through it.
 */
export async function resolveContext(req, sql) {
  const token = parseSessionToken(req);
  if (!token) {
    return null;
  }

  // One round trip: the session row (same guarantees as before — matching
  // token hash, ACTIVE account, not expired) plus the user's memberships with
  // their organization and the user's active employee in each organization.
  // Previously three sequential queries (session → memberships → employee).
  const rows = await sql`
    SELECT u.id, u.email, u.display_name, u.account_status, u.email_unverified, s.expires_at,
      COALESCE((
        SELECT json_agg(json_build_object(
          'organization_id', m.organization_id,
          'role', m.role,
          'scoped_area_id', m.scoped_area_id,
          'planner_scope_type', m.planner_scope_type,
          'organization_name', o.name,
          'organization_plan', o.plan,
          'employee_id', (
            SELECT e.id FROM employees e
            WHERE e.organization_id = m.organization_id
              AND e.user_id = u.id
              AND e.status = 'active'
            ORDER BY e.id
            LIMIT 1
          )
        ))
        FROM memberships m
        JOIN organizations o ON o.id = m.organization_id
        WHERE m.user_id = u.id
      ), '[]'::json) AS memberships
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ${hashToken(token)}
      AND u.account_status = 'ACTIVE'
      AND s.expires_at > NOW()
  `;
  if (rows.length === 0) {
    return null;
  }
  // `email_unverified` is only TRUE for password sign-ups that have not opened their verification link yet;
  // rows without the column (older test doubles) count as verified.
  const user = { id: rows[0].id, email: rows[0].email, displayName: rows[0].display_name, emailVerified: rows[0].email_unverified !== true };

  // Rows without the aggregated column (older test doubles of the session
  // query) fall back to the previous per-step queries; same result.
  const aggregated = Array.isArray(rows[0].memberships) ? rows[0].memberships : null;
  const memberships = aggregated ?? await sql`
    SELECT m.organization_id, m.role, m.scoped_area_id, m.planner_scope_type,
           o.name AS organization_name, o.plan AS organization_plan
    FROM memberships m
    JOIN organizations o ON o.id = m.organization_id
    WHERE m.user_id = ${user.id}
  `;
  if (memberships.length === 0) {
    return { user, organizationId: null, role: null, plan: null, employeeId: null, memberships: [] };
  }

  // Client may request an org via header, but only one it actually belongs to.
  // No silent fallback to the first membership: with several organizations
  // and no explicit valid selection the context has NO active organization
  // and data endpoints must refuse to serve (explicit selection required).
  const requestedOrg = String(req.headers?.['x-organization-id'] ?? '').trim();
  const membership = requestedOrg
    ? memberships.find((m) => m.organization_id === requestedOrg) ?? null
    : (memberships.length === 1 ? memberships[0] : null);

  let employeeId = null;
  let scopedAreaIds = [];
  let scopedEmployeeIds = [];

  if (membership) {
    if (aggregated) {
      employeeId = membership.employee_id ?? null;
    } else {
      const employeeRows = await sql`
        SELECT id FROM employees
        WHERE organization_id = ${membership.organization_id}
          AND user_id = ${user.id}
          AND status = 'active'
      `;
      employeeId = employeeRows[0]?.id ?? null;
    }

    if (membership.role === 'PLANNER') {
      try {
        const assignments = await sql`
          SELECT assignment_type, target_id
          FROM operational_assignments
          WHERE organization_id = ${membership.organization_id}
            AND subject_id = ${user.id}
            AND valid_to IS NULL
        `;
        scopedAreaIds = assignments
          .filter((a) => a.assignment_type === 'PLANNER_AREA')
          .map((a) => String(a.target_id));
        scopedEmployeeIds = assignments
          .filter((a) => a.assignment_type === 'PLANNER_EMPLOYEE')
          .map((a) => String(a.target_id));
      } catch {
        // Safe fallback if assignments table not queried (e.g. in older unit test mocks)
      }
      if (membership.scoped_area_id && !scopedAreaIds.includes(membership.scoped_area_id)) {
        scopedAreaIds.push(membership.scoped_area_id);
      }
    }
  }

  return {
    user,
    organizationId: membership?.organization_id ?? null,
    role: membership?.role ?? null,
    scopedAreaId: membership?.scoped_area_id ?? null,
    plannerScopeType: membership?.planner_scope_type ?? null,
    scopedAreaIds,
    scopedEmployeeIds,
    // Plan of the ACTIVE organization — the single backend authority for
    // entitlement checks (plans.js); null when no organization is selected.
    plan: membership?.organization_plan ?? null,
    employeeId,
    memberships: memberships.map((m) => ({
      organizationId: m.organization_id,
      organizationName: m.organization_name,
      role: m.role,
      scopedAreaId: m.scoped_area_id ?? null,
      plannerScopeType: m.planner_scope_type ?? null,
    })),
  };
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Guards an endpoint: 401 without session, 400 when the session has no
 * active organization (multi-org users must select one explicitly).
 */
export function requireOrgContext(ctx) {
  if (!ctx) {
    throw new HttpError(401, 'Not authenticated');
  }
  if (!ctx.organizationId) {
    throw new HttpError(400, 'Organization selection required');
  }
  return ctx;
}

/** Authentication guard for account-level endpoints that intentionally do not
 * require an active organization (registration onboarding and user profile). */
export function requireAuthenticatedContext(ctx) {
  if (!ctx) {
    throw new HttpError(401, 'Not authenticated');
  }
  return ctx;
}

/** Role guard: OWNER > ADMIN > PLANNER > EMPLOYEE. */
export function requireRole(ctx, minimum) {
  const rank = { EMPLOYEE: 1, PLANNER: 2, ADMIN: 3, OWNER: 4 };
  if (!ctx?.role || rank[ctx.role] === undefined || rank[minimum] === undefined || rank[ctx.role] < rank[minimum]) {
    throw new HttpError(403, 'Insufficient role');
  }
}

/**
 * Resolve the single access scope used by employee/import/shift data access.
 * This is deliberately pure: callers cannot widen the result with a
 * client-provided organization, area, or employee id.
 */
export function resolveAccessScope(membership) {
  const role = membership?.role;
  if (role === 'OWNER' || role === 'ADMIN') {
    return { type: 'ORGANIZATION' };
  }
  if (role === 'PLANNER') {
    const scopeType = membership?.plannerScopeType;
    if (scopeType === 'EMPLOYEES') {
      const employeeIds = (membership.scopedEmployeeIds || []).map((id) => String(id).trim()).filter(Boolean);
      return { type: 'EMPLOYEES', employeeIds };
    }
    if (scopeType === 'AREAS') {
      const areaIds = [
        ...(membership.scopedAreaIds || []),
        ...(membership.scopedAreaId ? [membership.scopedAreaId] : []),
      ].map((id) => String(id).trim()).filter(Boolean);
      return {
        type: 'AREAS',
        areaIds,
        areaId: areaIds[0] || null,
      };
    }
    if (scopeType === 'ORGANIZATION') {
      return { type: 'ORGANIZATION' };
    }
    const areaId = String(membership?.scopedAreaId ?? '').trim();
    return areaId ? { type: 'AREA', areaId } : { type: 'ORGANIZATION' };
  }
  if (role === 'EMPLOYEE') {
    const employeeId = String(membership?.employeeId ?? '').trim();
    if (!employeeId) {
      const error = new HttpError(403, 'Employee scope is unavailable');
      error.code = 'SCOPE_UNAVAILABLE';
      throw error;
    }
    return { type: 'SELF', employeeId };
  }
  const error = new HttpError(403, 'Access scope is unavailable');
  error.code = 'SCOPE_UNAVAILABLE';
  throw error;
}

/**
 * Resolve the effective scope for data and scheduling endpoints. The base
 * resolver remains pure for callers that already have all membership facts;
 * this layer adds the one organization-state-dependent rule from PD D-05:
 * an unassigned PLANNER is global only when the organization has no active
 * areas. The client never supplies this decision.
 */
/**
 * Is an employee row (`id`, `area_id`) inside an already-resolved access scope? Single definition used by roster
 * listing, importer matching and source-identity resolution so a scoped PLANNER never receives a wider roster.
 */
export function employeeRowInScope(scope, row) {
  if (!scope || !row) return false;
  if (scope.type === 'SELF') return row.id === scope.employeeId;
  const rowAreas = Array.isArray(row.area_ids)
    ? row.area_ids
    : (row.area_id ? [row.area_id] : []);
  if (scope.type === 'AREA') return rowAreas.includes(scope.areaId);
  if (scope.type === 'AREAS') return rowAreas.some((id) => (scope.areaIds || []).includes(id));
  if (scope.type === 'EMPLOYEES') return (scope.employeeIds || []).includes(row.id);
  return true; // ORGANIZATION
}

export async function resolveEffectiveAccessScope(sql, membership) {
  const scope = resolveAccessScope(membership);
  if (membership?.role !== 'PLANNER') {
    return scope;
  }
  if (scope.type === 'AREA') {
    return scope;
  }
  if (scope.type === 'AREAS') {
    if (!scope.areaIds || scope.areaIds.length === 0) {
      const error = new HttpError(403, 'Planner area assignment is required');
      error.code = 'SCOPE_UNAVAILABLE';
      throw error;
    }
    return scope;
  }
  if (scope.type === 'EMPLOYEES') {
    if (!scope.employeeIds || scope.employeeIds.length === 0) {
      const error = new HttpError(403, 'Planner employee assignment is required');
      error.code = 'SCOPE_UNAVAILABLE';
      throw error;
    }
    return scope;
  }
  if (scope.type === 'ORGANIZATION') {
    if (membership?.plannerScopeType === 'ORGANIZATION') {
      return scope;
    }
    const rows = await sql`
      SELECT COUNT(*)::int AS active_area_count
      FROM areas
      WHERE organization_id = ${membership.organizationId}
        AND active = TRUE
    `;
    if (Number(rows[0]?.active_area_count ?? 0) > 0) {
      const error = new HttpError(403, 'Planner area assignment is required for this organization');
      error.code = 'SCOPE_UNAVAILABLE';
      throw error;
    }
    return scope;
  }
  return scope;
}
