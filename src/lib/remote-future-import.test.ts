import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmRemoteFutureImport } from './remote';

const input = {
  fileName: 'f.xlsx', sourceFormat: 'excel', fileFingerprint: 'fp', employeeId: 'emp-1', shifts: [],
  periodYear: null, periodMonth: null, futureConsent: 'historical-and-auto-publish' as const,
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const sentConsents = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)).futureConsent);

afterEach(() => vi.unstubAllGlobals());

describe('confirmRemoteFutureImport — automatic publication', () => {
  it.each(['AUTO_PUBLISH_UNAVAILABLE', 'AUTO_PUBLISH_FORBIDDEN'])('keeps the import as a planning draft when the server answers %s', async (code) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(code === 'AUTO_PUBLISH_FORBIDDEN' ? 403 : 409, { error: 'no', code }))
      .mockResolvedValueOnce(json(200, { ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(confirmRemoteFutureImport(input)).resolves.toEqual({ ok: true });
    expect(sentConsents(fetchMock)).toEqual(['historical-and-auto-publish', 'historical-and-plan']);
  });

  it('does not retry any other failure', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json(409, { error: 'no', code: 'FUTURE_IMPORT_CONSENT_REQUIRED' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(confirmRemoteFutureImport(input)).rejects.toMatchObject({ code: 'FUTURE_IMPORT_CONSENT_REQUIRED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
