// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { setupLocalStorageMock } from '../../test-utils/local-storage';
import { I18nProvider } from '../../lib/i18n-react';
import { analyzeRiuImage } from '../../ingestion/adapters/riu-image';
import { ImportModal } from './ImportModal';

vi.mock('../../ingestion/adapters/riu-image', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ingestion/adapters/riu-image')>()),
  analyzeRiuImage: vi.fn(),
}));
vi.mock('../../lib/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/session')>()),
  apiFetch: vi.fn().mockRejectedValue(new Error('offline')),
}));

setupLocalStorageMock();
afterEach(cleanup);

const row = (date: string, startTime: string, endTime: string, shiftType: string) => ({
  date, startTime, endTime, shiftType, sourceFormat: 'png' as const, origin: 'IMP' as const, rawText: '', isValid: true, confidence: 1,
});

describe('ImportModal — RIU roster image', () => {
  it('reads the image on its own with the prefilled roster name and publishes its future rows', async () => {
    vi.mocked(analyzeRiuImage).mockResolvedValue({
      shifts: [row('2099-03-02', '08:00', '14:30', 'Regular'), row('2099-03-02', '14:30', '15:00', 'Comida'), row('2099-03-02', '15:00', '17:00', 'Regular')],
      periods: [{ month: 2, year: 2099 }, { month: 3, year: 2099 }],
    });
    const onConfirmImport = vi.fn().mockResolvedValue(true);
    localStorage.setItem('anclora_shiftimport_locale_v1', 'es');
    render(
      <I18nProvider>
        <ImportModal
          isOpen
          onClose={() => {}}
          onConfirmImport={onConfirmImport}
          initialContext={{ month: 2, year: 2099 }}
          initialFile={new File(['png'], 'Turnos_RIU.png', { type: 'image/png' })}
          employeePreset={{ name: 'TONI BALLESTEROS', externalId: 'TBA' }}
          riuImageAreaId="area-riu"
        />
      </I18nProvider>,
    );

    await waitFor(() => expect(analyzeRiuImage).toHaveBeenCalledTimes(1));
    expect(vi.mocked(analyzeRiuImage).mock.calls[0][1]).toBe('TONI BALLESTEROS');
    const confirm = await screen.findByRole('button', { name: /Confirmar Importación \(3 nuevos de 3 filas\)/ }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    expect(screen.queryByRole('radio')).toBeNull();
    confirm.click();
    await waitFor(() => expect(onConfirmImport).toHaveBeenCalledTimes(1));
    expect(onConfirmImport.mock.calls[0][3]).toBe('area-riu');
    expect(onConfirmImport.mock.calls[0][7]).toBe('historical-and-auto-publish');
    expect(analyzeRiuImage).toHaveBeenCalledTimes(1);
  });
});
