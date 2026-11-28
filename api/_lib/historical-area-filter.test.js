import { describe, expect, it } from 'vitest';
import { NO_AREA_FILTER, listEmployeeIdsWithShiftsInArea, listShifts } from './data.js';
import { getEffectiveStats } from './calendar.js';

const ORG = 'org-1';
const EMP = '11111111-1111-4111-8111-111111111111';
const AREA = '22222222-2222-4222-8222-222222222222';
const owner = { organizationId: ORG, role: 'OWNER', user: { id: 'u-1' }, scopedAreaIds: [], scopedEmployeeIds: [] };

/** Records every query; answers employee/area existence checks, everything else empty. */
function makeSql({ shiftEmployeeIds = [] } = {}) {
  const calls = [];
  const sql = (strings, ...values) => {
    const text = strings.join(' ? ').replace(/\s+/g, ' ').trim();
    calls.push({ text, values });
    if (/FROM employees/.test(text) && /WHERE id = \?/.test(text)) return Promise.resolve([{ id: EMP, organization_id: ORG, area_id: AREA }]);
    if (/FROM areas/.test(text)) return Promise.resolve([{ id: AREA }]);
    if (/SELECT DISTINCT employee_id FROM shifts/.test(text)) return Promise.resolve(shiftEmployeeIds.map((employee_id) => ({ employee_id })));
    return Promise.resolve([]);
  };
  sql.transaction = async (fn) => Promise.all(fn(sql));
  return { sql, calls };
}
const shiftQueries = (calls) => calls.filter((c) => /FROM shifts\s+WHERE organization_id = \? AND employee_id = \?/.test(c.text));

describe('historical area filter (shifts own area_id)', () => {
  it('"(Sin áreas)" loads the employee shifts whose area_id IS NULL, independent of current assignments', async () => {
    const { sql, calls } = makeSql();
    await listShifts(sql, owner, EMP, { areaId: NO_AREA_FILTER });
    const [query] = shiftQueries(calls);
    expect(query.text).toContain('AND area_id IS NULL');
    expect(query.text).not.toContain('AND area_id = ?');
    expect(query.values).not.toContain(NO_AREA_FILTER);
  });

  it('a specific area keeps filtering by the shift area, and no filter keeps every shift', async () => {
    const area = makeSql();
    await listShifts(area.sql, owner, EMP, { areaId: AREA });
    expect(shiftQueries(area.calls)[0].text).toContain('AND area_id = ?');
    const all = makeSql();
    await listShifts(all.sql, owner, EMP, {});
    expect(shiftQueries(all.calls)[0].text).not.toMatch(/area_id (IS NULL|= \?)/);
  });

  it('statistics use the same historical criterion', async () => {
    const { sql, calls } = makeSql();
    await getEffectiveStats(sql, owner, EMP, 2026, { month: 10, areaId: NO_AREA_FILTER, today: '2026-11-28' });
    const statsQuery = calls.find((c) => /FROM shifts WHERE organization_id = \? AND employee_id = \?/.test(c.text) && /date BETWEEN/.test(c.text));
    expect(statsQuery.text).toContain('AND area_id IS NULL');
  });

  it('historical roster returns employees with shifts in the range for the area or without area', async () => {
    const none = makeSql({ shiftEmployeeIds: [EMP] });
    expect(await listEmployeeIdsWithShiftsInArea(none.sql, owner, { areaId: NO_AREA_FILTER, from: '2026-08-01', to: '2026-08-31' })).toEqual([EMP]);
    expect(none.calls.at(-1).text).toContain('area_id IS NULL');
    expect(none.calls.at(-1).values).toEqual([ORG, '2026-08-01', '2026-08-31']);

    const area = makeSql({ shiftEmployeeIds: [EMP] });
    await listEmployeeIdsWithShiftsInArea(area.sql, owner, { areaId: AREA, from: '2026-10-01', to: '2026-10-31' });
    expect(area.calls.at(-1).text).toContain('AND area_id = ?');
  });

  it('historical roster is organization-scope only and validates its inputs', async () => {
    const employee = { ...owner, role: 'EMPLOYEE', employeeId: EMP };
    expect(await listEmployeeIdsWithShiftsInArea(makeSql().sql, employee, { areaId: NO_AREA_FILTER, from: '2026-08-01', to: '2026-08-31' })).toEqual([]);
    await expect(listEmployeeIdsWithShiftsInArea(makeSql().sql, owner, { areaId: NO_AREA_FILTER, from: 'agosto', to: '2026-08-31' }))
      .rejects.toMatchObject({ status: 400 });
  });
});
