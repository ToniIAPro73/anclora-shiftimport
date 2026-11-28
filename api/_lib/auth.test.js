import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { parseSessionToken, requireAuthenticatedContext, requireOrgContext, requireRole, resolveAccessScope, resolveContext, resolveEffectiveAccessScope, SESSION_COOKIE } from './auth.js';

/**
 * Security-context tests (Fase 1.1): multi-org resolution must never pick
 * the first membership silently, expired/invalid sessions must fail closed.
 */

const tokenHash = (token) => createHash('sha256').update(token).digest('hex');

function makeAuthFakeSql({ session = null, memberships = [], employees = [] } = {}) {
  const sql = (strings, ...values) => {
    const text = strings.join(' ? ').replace(/\s+/g, ' ').trim();
    if (text.includes('FROM sessions')) {
      return Promise.resolve(
        session && session.token_hash === values[0] && new Date(session.expires_at) > new Date()
          ? [{ id: session.user_id, email: 'u@example.com', display_name: 'U', account_status: 'ACTIVE', expires_at: session.expires_at }]
          : [],
      );
    }
    if (text.includes('FROM memberships')) {
      return Promise.resolve(memberships.filter((m) => m.user_id === values[0]));
    }
    if (text.includes('FROM employees')) {
      return Promise.resolve(employees.filter(
        (e) => e.organization_id === values[0] && e.user_id === values[1] && e.status === 'active',
      ));
    }
    return Promise.resolve([]);
  };
  return sql;
}

const reqWith = (token, orgHeader) => ({
  headers: {
    cookie: token ? `${SESSION_COOKIE}=${token}` : '',
    ...(orgHeader ? { 'x-organization-id': orgHeader } : {}),
  },
});

const TOKEN = 'tok-abc';
const baseSession = {
  token_hash: tokenHash(TOKEN),
  user_id: 'user-1',
  expires_at: new Date(Date.now() + 60_000).toISOString(),
};
const membership = (org, role = 'EMPLOYEE') => ({
  user_id: 'user-1', organization_id: org, role,
  organization_name: `Org ${org}`,
});

describe('parseSessionToken', () => {
  it('extracts the session cookie', () => {
    expect(parseSessionToken(reqWith('abc123'))).toBe('abc123');
    expect(parseSessionToken({ headers: { cookie: 'other=1; anclora_session=xyz' } })).toBe('xyz');
    expect(parseSessionToken({ headers: {} })).toBeNull();
  });
});

describe('resolveContext — session validity', () => {
  it('no token → null', async () => {
    const sql = makeAuthFakeSql({ session: baseSession });
    expect(await resolveContext(reqWith(null), sql)).toBeNull();
  });

  it('expired session → null (fail closed)', async () => {
    const sql = makeAuthFakeSql({
      session: { ...baseSession, expires_at: new Date(Date.now() - 60_000).toISOString() },
    });
    expect(await resolveContext(reqWith(TOKEN), sql)).toBeNull();
  });

  it('valid session resolves user and memberships', async () => {
    const sql = makeAuthFakeSql({ session: baseSession, memberships: [membership('org-1')] });
    const ctx = await resolveContext(reqWith(TOKEN), sql);
    expect(ctx.user.id).toBe('user-1');
    expect(ctx.memberships).toHaveLength(1);
  });
});

describe('resolveContext — multi-org', () => {
  it('single membership activates automatically', async () => {
    const sql = makeAuthFakeSql({
      session: baseSession,
      memberships: [membership('org-1')],
      employees: [{ id: 'emp-1', organization_id: 'org-1', user_id: 'user-1', status: 'active' }],
    });
    const ctx = await resolveContext(reqWith(TOKEN), sql);
    expect(ctx.organizationId).toBe('org-1');
    expect(ctx.employeeId).toBe('emp-1');
  });

  it('multiple memberships without header → NO active organization', async () => {
    const sql = makeAuthFakeSql({
      session: baseSession,
      memberships: [membership('org-1'), membership('org-2')],
    });
    const ctx = await resolveContext(reqWith(TOKEN), sql);
    expect(ctx.organizationId).toBeNull();
    expect(ctx.role).toBeNull();
    expect(ctx.employeeId).toBeNull();
  });

  it('explicit valid header selects that organization', async () => {
    const sql = makeAuthFakeSql({
      session: baseSession,
      memberships: [membership('org-1', 'ADMIN'), membership('org-2', 'EMPLOYEE')],
    });
    const ctx = await resolveContext(reqWith(TOKEN, 'org-2'), sql);
    expect(ctx.organizationId).toBe('org-2');
    expect(ctx.role).toBe('EMPLOYEE');
  });

  it('header with a foreign organization is NOT honored', async () => {
    const sql = makeAuthFakeSql({
      session: baseSession,
      memberships: [membership('org-1')],
    });
    const ctx = await resolveContext(reqWith(TOKEN, 'org-foreign'), sql);
    expect(ctx.organizationId).toBeNull();
  });
});

describe('requireOrgContext', () => {
  it('401 without session, 400 without active organization', () => {
    expect(() => requireOrgContext(null)).toThrowError(expect.objectContaining({ status: 401 }));
    expect(() => requireOrgContext({ organizationId: null })).toThrowError(expect.objectContaining({ status: 400 }));
    expect(requireOrgContext({ organizationId: 'org-1' }).organizationId).toBe('org-1');
  });
});

describe('requireAuthenticatedContext', () => {
  it('allows account-level contexts without an active organization', () => {
    const ctx = { user: { id: 'user-1' }, organizationId: null };
    expect(requireAuthenticatedContext(ctx)).toBe(ctx);
  });

  it('returns 401 without a session context', () => {
    expect(() => requireAuthenticatedContext(null))
      .toThrowError(expect.objectContaining({ status: 401 }));
  });
});

describe('requireRole — MVP role hierarchy', () => {
  it('orders OWNER > ADMIN > PLANNER > EMPLOYEE', () => {
    expect(() => requireRole({ role: 'OWNER' }, 'ADMIN')).not.toThrow();
    expect(() => requireRole({ role: 'ADMIN' }, 'PLANNER')).not.toThrow();
    expect(() => requireRole({ role: 'PLANNER' }, 'ADMIN')).toThrowError(expect.objectContaining({ status: 403 }));
    expect(() => requireRole({ role: 'EMPLOYEE' }, 'PLANNER')).toThrowError(expect.objectContaining({ status: 403 }));
  });

  it('fails closed for unknown roles and thresholds', () => {
    expect(() => requireRole({ role: 'AUDITOR' }, 'EMPLOYEE')).toThrowError(expect.objectContaining({ status: 403 }));
    expect(() => requireRole({ role: 'OWNER' }, 'AUDITOR')).toThrowError(expect.objectContaining({ status: 403 }));
  });
});

describe('resolveAccessScope — MVP scopes', () => {
  it('resolves organization scope for OWNER, ADMIN, and unassigned PLANNER', () => {
    expect(resolveAccessScope({ role: 'OWNER' })).toEqual({ type: 'ORGANIZATION' });
    expect(resolveAccessScope({ role: 'ADMIN' })).toEqual({ type: 'ORGANIZATION' });
    expect(resolveAccessScope({ role: 'PLANNER', scopedAreaId: null })).toEqual({ type: 'ORGANIZATION' });
  });

  it('resolves an area-scoped PLANNER', () => {
    expect(resolveAccessScope({ role: 'PLANNER', scopedAreaId: 'area-1' }))
      .toEqual({ type: 'AREA', areaId: 'area-1' });
  });

  it('resolves SELF only through the linked employee', () => {
    expect(resolveAccessScope({ role: 'EMPLOYEE', employeeId: 'employee-1' }))
      .toEqual({ type: 'SELF', employeeId: 'employee-1' });
  });

  it('fails closed when an employee has no link or the role is unknown', () => {
    expect(() => resolveAccessScope({ role: 'EMPLOYEE', employeeId: null }))
      .toThrowError(expect.objectContaining({ status: 403, code: 'SCOPE_UNAVAILABLE' }));
    expect(() => resolveAccessScope({ role: 'AUDITOR' }))
      .toThrowError(expect.objectContaining({ status: 403, code: 'SCOPE_UNAVAILABLE' }));
  });
});

describe('resolveEffectiveAccessScope — approved D-05 rule', () => {
  const plannerWithoutArea = { role: 'PLANNER', organizationId: 'org-1', scopedAreaId: null };
  const sqlWithActiveAreas = () => async () => [{ active_area_count: 1 }];
  const sqlWithoutActiveAreas = () => async () => [{ active_area_count: 0 }];

  it('blocks an unassigned planner when the organization has active areas', async () => {
    await expect(resolveEffectiveAccessScope(sqlWithActiveAreas(), plannerWithoutArea))
      .rejects.toMatchObject({ status: 403, code: 'SCOPE_UNAVAILABLE' });
  });

  it('keeps organization scope when the organization has no active areas', async () => {
    await expect(resolveEffectiveAccessScope(sqlWithoutActiveAreas(), plannerWithoutArea))
      .resolves.toEqual({ type: 'ORGANIZATION' });
  });

  it('does not query or alter an explicitly area-scoped planner', async () => {
    const sql = vi.fn();
    await expect(resolveEffectiveAccessScope(sql, { ...plannerWithoutArea, scopedAreaId: 'area-1' }))
      .resolves.toEqual({ type: 'AREA', areaId: 'area-1' });
    expect(sql).not.toHaveBeenCalled();
  });

  it('resolves explicit ORGANIZATION scope for planner even when active areas exist', async () => {
    const explicitOrgPlanner = {
      role: 'PLANNER',
      organizationId: 'org-1',
      plannerScopeType: 'ORGANIZATION',
    };
    await expect(resolveEffectiveAccessScope(sqlWithActiveAreas(), explicitOrgPlanner))
      .resolves.toEqual({ type: 'ORGANIZATION' });
  });

  it('resolves multi-area scope for AREAS planner and fails closed if empty', async () => {
    const areasPlanner = {
      role: 'PLANNER',
      organizationId: 'org-1',
      plannerScopeType: 'AREAS',
      scopedAreaIds: ['area-1', 'area-2'],
    };
    await expect(resolveEffectiveAccessScope(sqlWithActiveAreas(), areasPlanner))
      .resolves.toEqual({ type: 'AREAS', areaIds: ['area-1', 'area-2'], areaId: 'area-1' });

    const emptyAreasPlanner = {
      role: 'PLANNER',
      organizationId: 'org-1',
      plannerScopeType: 'AREAS',
      scopedAreaIds: [],
    };
    await expect(resolveEffectiveAccessScope(sqlWithActiveAreas(), emptyAreasPlanner))
      .rejects.toMatchObject({ status: 403, code: 'SCOPE_UNAVAILABLE' });
  });

  it('resolves employee set scope for EMPLOYEES planner and fails closed if empty', async () => {
    const empPlanner = {
      role: 'PLANNER',
      organizationId: 'org-1',
      plannerScopeType: 'EMPLOYEES',
      scopedEmployeeIds: ['emp-1', 'emp-2'],
    };
    await expect(resolveEffectiveAccessScope(sqlWithActiveAreas(), empPlanner))
      .resolves.toEqual({ type: 'EMPLOYEES', employeeIds: ['emp-1', 'emp-2'] });

    const emptyEmpPlanner = {
      role: 'PLANNER',
      organizationId: 'org-1',
      plannerScopeType: 'EMPLOYEES',
      scopedEmployeeIds: [],
    };
    await expect(resolveEffectiveAccessScope(sqlWithActiveAreas(), emptyEmpPlanner))
      .rejects.toMatchObject({ status: 403, code: 'SCOPE_UNAVAILABLE' });
  });
});

describe('resolveContext — single round trip', () => {
  const ORG_A = 'org-a';
  const ORG_B = 'org-b';
  const makeAggregatedSql = (memberships) => {
    const calls = [];
    const sql = (strings, ...values) => {
      const text = strings.join(' ? ').replace(/\s+/g, ' ').trim();
      calls.push(text);
      if (text.includes('FROM sessions')) {
        return Promise.resolve([{ id: 'user-1', email: 'u@example.com', display_name: 'U', account_status: 'ACTIVE', expires_at: new Date(Date.now() + 60_000), memberships }]);
      }
      return Promise.resolve([]);
    };
    return { sql, calls };
  };
  const req = (org) => ({ headers: { cookie: 'anclora_session=tok', ...(org ? { 'x-organization-id': org } : {}) } });

  it('resolves session, memberships and active employee from one query (same guarantees in its WHERE clause)', async () => {
    const { sql, calls } = makeAggregatedSql([
      { organization_id: ORG_A, role: 'ADMIN', scoped_area_id: null, planner_scope_type: null, organization_name: 'A', organization_plan: 'team', employee_id: 'emp-1' },
    ]);
    const ctx = await resolveContext(req(), sql);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("u.account_status = 'ACTIVE'");
    expect(calls[0]).toContain('s.expires_at > NOW()');
    expect(calls[0]).toContain('s.token_hash = ?');
    expect(ctx).toMatchObject({ organizationId: ORG_A, role: 'ADMIN', plan: 'team', employeeId: 'emp-1' });
  });

  it('keeps explicit organization selection: an org the user does not belong to resolves to no active organization', async () => {
    const { sql } = makeAggregatedSql([
      { organization_id: ORG_A, role: 'ADMIN', organization_name: 'A', organization_plan: 'team', employee_id: null },
      { organization_id: ORG_B, role: 'EMPLOYEE', organization_name: 'B', organization_plan: 'team', employee_id: 'emp-b' },
    ]);
    expect((await resolveContext(req(), sql)).organizationId).toBeNull();
    expect((await resolveContext(req('org-foreign'), sql)).organizationId).toBeNull();
    expect(await resolveContext(req(ORG_B), sql)).toMatchObject({ organizationId: ORG_B, role: 'EMPLOYEE', employeeId: 'emp-b' });
  });

  it('a user without memberships gets an organization-less context', async () => {
    const { sql } = makeAggregatedSql([]);
    expect(await resolveContext(req(), sql)).toMatchObject({ organizationId: null, role: null, memberships: [] });
  });
});
