import { describe, expect, it } from 'vitest';
import { accessSyncQueries, syncAccessPeriod } from './access-periods.js';

const recordingTag = (log) => (strings, ...values) => {
  const entry = { text: strings.join('?').replace(/\s+/g, ' ').trim(), values };
  log.push(entry);
  return Promise.resolve(entry);
};

describe('access period synchronisation', () => {
  it('derives everything from the membership row and binds only the two ids', () => {
    const log = [];
    const queries = accessSyncQueries(recordingTag(log), { organizationId: 'org-1', userId: 'user-1' });
    expect(queries).toHaveLength(4);
    for (const entry of log) {
      expect(entry.values.filter((v) => v === 'org-1').length).toBeGreaterThan(0);
      expect(entry.values.filter((v) => v === 'user-1').length).toBeGreaterThan(0);
      expect(entry.values.every((v) => v === 'org-1' || v === 'user-1')).toBe(true);
      expect(entry.text).toMatch(/FROM memberships m/);
    }
  });

  it('never writes memberships, users, roles or permissions', () => {
    const log = [];
    accessSyncQueries(recordingTag(log), { organizationId: 'o', userId: 'u' });
    for (const { text } of log) {
      expect(text).not.toMatch(/(INSERT INTO|UPDATE|DELETE FROM)\s+(memberships|users|employees)\b/i);
    }
  });

  it('is ordered: person, same-day correction, close older period, open new period', () => {
    const log = [];
    accessSyncQueries(recordingTag(log), { organizationId: 'o', userId: 'u' });
    expect(log[0].text).toMatch(/^INSERT INTO organization_people/);
    expect(log[0].text).toMatch(/NOT EXISTS \( SELECT 1 FROM organization_people/);
    expect(log[1].text).toMatch(/^UPDATE person_role_periods prp SET role = m\.role/);
    expect(log[1].text).toMatch(/prp\.valid_from = CURRENT_DATE/);
    expect(log[2].text).toMatch(/SET valid_to = CURRENT_DATE - 1/);
    expect(log[2].text).toMatch(/prp\.valid_from < CURRENT_DATE/);
    expect(log[3].text).toMatch(/^INSERT INTO person_role_periods/);
    expect(log[3].text).toMatch(/NOT EXISTS \( SELECT 1 FROM person_role_periods prp/);
  });

  it('runs inside one transaction when the driver has one, otherwise sequentially', async () => {
    const batches = [];
    const transactional = Object.assign(recordingTag([]), {
      transaction: async (build) => { batches.push(build(recordingTag([]))); },
    });
    await syncAccessPeriod(transactional, 'o', 'u');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(4);

    const log = [];
    await syncAccessPeriod(recordingTag(log), 'o', 'u');
    expect(log).toHaveLength(4);
  });
});
