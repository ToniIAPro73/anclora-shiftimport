// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setupLocalStorageMock } from '../../test-utils/local-storage';
import { I18nProvider } from '../../lib/i18n-react';
import { loadFormatProfiles } from '../../lib/format-profiles';
import { resolveShiftTypeId, setShiftTypeArchived, upsertShiftType } from '../../lib/shift-types';
import { analyzeItemsForImport } from '../../ingestion/analysis';
import { generateAssistantQuestions, AssistantAnswers, AssistantQuestion } from '../../ingestion/assistant';
import { EmployeeSelector } from '../../ingestion/core/row-detection';
import { PdfTextItem } from '../../ingestion/core/text-items';
import { detectCalendarContextFromItems } from '../../ingestion/parsers/parse-items';
import {
  analyzeRosterTable,
  generateTabularQuestions,
  parseRosterTable,
} from '../../ingestion/tabular-assistant';
import {
  TYPE_A_FIXTURE_ITEMS as BASE_TYPE_A_FIXTURE_ITEMS,
  TYPE_A_SELECTOR,
} from '../../ingestion/fixtures/type-a.fixture';
import { ProfileAssistantPanel, AssistantCompletion } from './ProfileAssistantPanel';

// DL and AJ now default to Libre; substitute genuinely unknown codes to keep testing the unknown-code assistant flow.
const TYPE_A_FIXTURE_ITEMS = BASE_TYPE_A_FIXTURE_ITEMS.map((item) => (
  item.text === 'DL' ? { ...item, text: 'XX' } : item.text === 'AJ' ? { ...item, text: 'YY' } : item
));

setupLocalStorageMock();
afterEach(cleanup);

const CONTEXT = detectCalendarContextFromItems(TYPE_A_FIXTURE_ITEMS);

function setup(selector: EmployeeSelector) {
  const analysis = analyzeItemsForImport(TYPE_A_FIXTURE_ITEMS, CONTEXT, selector);
  const questions = generateAssistantQuestions(TYPE_A_FIXTURE_ITEMS, CONTEXT, analysis);
  return { analysis, questions };
}

function renderPanel(
  questions: AssistantQuestion[],
  analysis: ReturnType<typeof analyzeItemsForImport> | null,
  selector: EmployeeSelector,
  onComplete: (result: AssistantCompletion) => void = () => {},
  onCancel: () => void = () => {},
  options: {
    items?: PdfTextItem[];
    context?: typeof CONTEXT;
    table?: ReturnType<typeof parseRosterTable>;
    styleOnly?: boolean;
    onStyleComplete?: (answers: AssistantAnswers) => void;
  } = {},
) {
  return render(
    <I18nProvider>
      <ProfileAssistantPanel
        questions={questions}
        items={options.items ?? TYPE_A_FIXTURE_ITEMS}
        context={options.context ?? CONTEXT}
        analysis={analysis}
        table={options.table ?? null}
        selector={selector}
        onComplete={onComplete}
        styleOnly={options.styleOnly}
        onStyleComplete={options.onStyleComplete}
        onCancel={onCancel}
      />
    </I18nProvider>,
  );
}

describe('ProfileAssistantPanel', () => {
  it('classifies grouped unknown XLSX styles without exposing internal style ids', () => {
    const questions: AssistantQuestion[] = [
      { kind: 'token-meaning', token: '__xlsx_style__:AEFC04' },
      { kind: 'token-meaning', token: '__xlsx_style__:A9D0F5' },
    ];
    const onStyleComplete = vi.fn();
    renderPanel(questions, null, TYPE_A_SELECTOR, () => {}, () => {}, { styleOnly: true, onStyleComplete });

    expect(screen.getAllByTestId(/^assistant-color-question-/)).toHaveLength(2);
    expect(screen.getAllByRole('img', { name: /Color detectado/ })).toHaveLength(2);
    expect(document.body.textContent).not.toContain('__xlsx_style__');
    expect((screen.getByText('Aplicar y continuar') as HTMLButtonElement).disabled).toBe(true);

    const typeSelectors = screen.getAllByRole('button', { name: /Color detectado.*Tipo de turno/ });
    fireEvent.click(typeSelectors[0]);
    fireEvent.click(screen.getByText('Vacaciones'));
    fireEvent.click(screen.getAllByText('Ignorar este color')[1]);
    expect((screen.getByText('Aplicar y continuar') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByText('Aplicar y continuar'));
    expect(onStyleComplete).toHaveBeenCalledTimes(1);
  });

  it('renders the row-selection question with the candidate labels', () => {
    const unknownSelector: EmployeeSelector = { employeeName: 'Nadie', employeeIdentifiers: [] };
    const { analysis, questions } = setup(unknownSelector);
    renderPanel(questions, analysis, unknownSelector);

    expect(screen.getByText('¿Cuál de estas filas eres tú?')).toBeTruthy();
    expect(screen.getByText('Carlos Ruiz (1002)')).toBeTruthy();
    expect(screen.getByText('Ana Martinez (1001)')).toBeTruthy();
    // Confirm stays disabled until a row is picked.
    expect((screen.getByText('Aplicar y continuar') as HTMLButtonElement).disabled).toBe(true);
  });

  it('completing with a selected row asks about newly revealed codes, then completes', () => {
    const unknownSelector: EmployeeSelector = { employeeName: 'Nadie', employeeIdentifiers: [] };
    const { analysis, questions } = setup(unknownSelector);
    const onComplete = vi.fn();
    renderPanel(questions, analysis, unknownSelector, onComplete);

    fireEvent.click(screen.getByText('Ana Martinez (1001)'));
    fireEvent.click(screen.getByText('Aplicar y continuar'));

    // The picked row's cells reveal DL/AJ — asked now, not silently excluded.
    expect(onComplete).not.toHaveBeenCalled();
    expect(screen.getByText('¿Qué turno representa XX?')).toBeTruthy();
    expect(screen.getByText('¿Qué turno representa YY?')).toBeTruthy();

    fireEvent.click(screen.getAllByText('Descanso')[0]);
    fireEvent.click(screen.getAllByText('Descanso')[1]);
    fireEvent.click(screen.getByText('Aplicar y continuar'));

    expect(onComplete).toHaveBeenCalledTimes(1);
    const result = onComplete.mock.calls[0][0] as AssistantCompletion;
    expect(result.shifts.length).toBeGreaterThan(0);
    expect(result.quality.shifts).toEqual(result.shifts);
    expect(result.profile).not.toBeNull();
  });

  it('supports shift-code work/rest answers and applies the aliases', () => {
    const { analysis, questions } = setup(TYPE_A_SELECTOR);
    expect(questions.map((q) => q.kind)).toEqual(['shift-code', 'shift-code']);
    const onComplete = vi.fn();
    renderPanel(questions, analysis, TYPE_A_SELECTOR, onComplete);

    expect(screen.getByText('¿Qué turno representa XX?')).toBeTruthy();
    expect(screen.getByText('¿Qué turno representa YY?')).toBeTruthy();

    // XX = rest (Libre). YY = work: times are required before confirming.
    fireEvent.click(screen.getAllByText('Descanso')[0]);
    fireEvent.click(screen.getAllByText('Turno de trabajo')[1]);
    expect((screen.getByText('Aplicar y continuar') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Hora Inicio'), { target: { value: '08:00' } });
    fireEvent.change(screen.getByLabelText('Hora Fin'), { target: { value: '16:00' } });
    fireEvent.click(screen.getByText('Aplicar y continuar'));

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(resolveShiftTypeId('XX')).toBe('Libre');
    expect(resolveShiftTypeId('YY')).toBe('Regular');
    // The learned work code rebuilt its shift on the re-parse (GS-10).
    const result = onComplete.mock.calls[0][0] as AssistantCompletion;
    expect(result.shifts.some((shift) => shift.rawText.includes('YY') && shift.startTime === '08:00')).toBe(true);
  });

  it('offers active custom shift types and excludes archived types', () => {
    localStorage.clear();
    upsertShiftType({
      id: 'Guardia',
      label: 'Guardia',
      shortLabel: 'Guardia',
      color: '#111111',
      countsAsWork: true,
    });
    upsertShiftType({
      id: 'Archivado',
      label: 'Archivado',
      shortLabel: 'Archivado',
      color: '#222222',
      countsAsWork: false,
    });
    setShiftTypeArchived('Archivado', true);

    const { analysis, questions } = setup(TYPE_A_SELECTOR);
    renderPanel(questions, analysis, TYPE_A_SELECTOR);

    fireEvent.click(screen.getAllByText('Otro')[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Elige el tipo' }));
    expect(screen.getByText('Guardia')).toBeTruthy();
    expect(screen.queryByText('Archivado')).toBeNull();
  });

  it('persists the format profile without any PII (no candidate labels, names or ids)', () => {
    const unknownSelector: EmployeeSelector = { employeeName: 'Nadie', employeeIdentifiers: [] };
    const { analysis, questions } = setup(unknownSelector);
    renderPanel(questions, analysis, unknownSelector);

    fireEvent.click(screen.getByText('Ana Martinez (1001)'));
    fireEvent.click(screen.getByText('Aplicar y continuar'));
    // Follow-up round: classify the codes revealed by the picked row.
    fireEvent.click(screen.getAllByText('Descanso')[0]);
    fireEvent.click(screen.getAllByText('Descanso')[1]);
    fireEvent.click(screen.getByText('Aplicar y continuar'));

    const profiles = loadFormatProfiles();
    expect(profiles).toHaveLength(1);
    const serialized = JSON.stringify(profiles[0]);
    expect(serialized).not.toContain('Ana');
    expect(serialized).not.toContain('Carlos');
    expect(serialized).not.toContain('1001');
    expect(serialized).not.toContain('1002');
    // The row survives only as a manual-row strategy + index.
    expect(profiles[0].employeeRow).toEqual({ strategy: 'manual-row', rowIndex: 1 });
  });

  it('does not persist anything when the save-profile checkbox is unchecked', () => {
    const { analysis, questions } = setup(TYPE_A_SELECTOR);
    const onComplete = vi.fn();
    renderPanel(questions, analysis, TYPE_A_SELECTOR, onComplete);

    fireEvent.click(screen.getByLabelText('Guardar este formato para próximos meses'));
    // Both unknown codes must be classified before confirming.
    fireEvent.click(screen.getAllByText('Descanso')[0]);
    fireEvent.click(screen.getAllByText('Descanso')[1]);
    fireEvent.click(screen.getByText('Aplicar y continuar'));

    expect(loadFormatProfiles()).toHaveLength(0);
    expect((onComplete.mock.calls[0][0] as AssistantCompletion).profile).toBeNull();
  });

  it('a saveCandidate failure never blocks the import — onComplete still fires, and the caller is notified', async () => {
    const { analysis, questions } = setup(TYPE_A_SELECTOR);
    const onComplete = vi.fn();
    const onSaveCandidateError = vi.fn();
    const failingStore: import('../../lib/format-profile-store').FormatProfileStore = {
      list: async () => [],
      findMatch: async () => null,
      saveCandidate: async () => { throw new Error('network down'); },
      recordUse: async () => {},
      confirm: async () => { throw new Error('not implemented'); },
      deprecate: async () => { throw new Error('not implemented'); },
      reactivate: async () => { throw new Error('not implemented'); },
      rename: async () => { throw new Error('not implemented'); },
    };

    render(
      <I18nProvider>
        <ProfileAssistantPanel
          questions={questions}
          items={TYPE_A_FIXTURE_ITEMS}
          context={CONTEXT}
          analysis={analysis}
          table={null}
          selector={TYPE_A_SELECTOR}
          onComplete={onComplete}
          onCancel={() => {}}
          store={failingStore}
          onSaveCandidateError={onSaveCandidateError}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getAllByText('Descanso')[0]);
    fireEvent.click(screen.getAllByText('Descanso')[1]);
    fireEvent.click(screen.getByText('Aplicar y continuar'));

    // The import completes synchronously — it never waits on the save.
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect((onComplete.mock.calls[0][0] as AssistantCompletion).profile).not.toBeNull();

    // The rejected saveCandidate is observed asynchronously, not silently.
    await waitFor(() => expect(onSaveCandidateError).toHaveBeenCalledTimes(1));
  });

  it('calls onCancel without completing', () => {
    const { analysis, questions } = setup(TYPE_A_SELECTOR);
    const onComplete = vi.fn();
    const onCancel = vi.fn();
    renderPanel(questions, analysis, TYPE_A_SELECTOR, onComplete, onCancel);

    fireEvent.click(screen.getByText('Cancelar'));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('day-mapping: rejecting the proposed day asks for the correct one and re-parses with it', () => {
    // Grid whose last cell sits 20px from the 05/08 header (beyond the
    // profile's columnMatchMaxDistance): unmatched group → day-mapping question.
    const shiftedItems: PdfTextItem[] = [
      { text: 'PERIODO: AGOSTO 2026', x: 400, y: 450, width: 0, height: 0, page: 1 },
      { text: '01/08', x: 100, y: 400, width: 0, height: 0, page: 1 },
      { text: '02/08', x: 200, y: 400, width: 0, height: 0, page: 1 },
      { text: '03/08', x: 300, y: 400, width: 0, height: 0, page: 1 },
      { text: '04/08', x: 400, y: 400, width: 0, height: 0, page: 1 },
      { text: '05/08', x: 500, y: 400, width: 0, height: 0, page: 1 },
      { text: 'Carlos Ruiz', x: 30, y: 300, width: 0, height: 0, page: 1 },
      { text: '(1002)', x: 55, y: 300, width: 0, height: 0, page: 1 },
      { text: 'Ana Martinez', x: 30, y: 200, width: 0, height: 0, page: 1 },
      { text: '(1001)', x: 55, y: 200, width: 0, height: 0, page: 1 },
      { text: '08:00-16:00', x: 100, y: 200, width: 0, height: 0, page: 1 },
      { text: 'OFF', x: 200, y: 200, width: 0, height: 0, page: 1 },
      { text: '08:00-16:00', x: 300, y: 200, width: 0, height: 0, page: 1 },
      { text: 'OFF', x: 400, y: 200, width: 0, height: 0, page: 1 },
      { text: '17:00-01:00', x: 520, y: 200, width: 0, height: 0, page: 1 },
    ];
    const context = detectCalendarContextFromItems(shiftedItems);
    const analysis = analyzeItemsForImport(shiftedItems, context, TYPE_A_SELECTOR);
    const questions = generateAssistantQuestions(shiftedItems, context, analysis);
    expect(questions.some((q) => q.kind === 'day-mapping')).toBe(true);

    const onComplete = vi.fn();
    renderPanel(questions, analysis, TYPE_A_SELECTOR, onComplete, () => {}, { items: shiftedItems, context });

    expect(screen.getByText('¿Esta columna corresponde al día 5?')).toBeTruthy();
    // Reject → the corrected-day input appears; confirm stays disabled until filled.
    fireEvent.click(screen.getByText('No'));
    const dayInput = screen.getByLabelText('Indica a qué día corresponde esta columna');
    expect((screen.getByText('Aplicar y continuar') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(dayInput, { target: { value: '5' } });
    fireEvent.click(screen.getByText('Aplicar y continuar'));

    expect(onComplete).toHaveBeenCalledTimes(1);
    const result = onComplete.mock.calls[0][0] as AssistantCompletion;
    expect(result.shifts.some((shift) =>
      shift.date === '2026-08-05' && shift.startTime === '17:00' && shift.endTime === '01:00')).toBe(true);
    expect(result.profile?.dayColumnMap).toEqual({ 4: 5 });
  });

  it('CSV path: renders tabular questions without item analysis and completes PII-free', () => {
    const table = parseRosterTable([
      'Empleado,1,2,3',
      'Ana Martinez,08:00-16:00,OFF,ZZ',
      'Carlos Ruiz,OFF,OFF,OFF',
    ].join('\n'))!;
    const unknownSelector: EmployeeSelector = { employeeName: 'Nadie', employeeIdentifiers: [] };
    const questions = generateTabularQuestions(table, analyzeRosterTable(table, unknownSelector));
    expect(questions.map((q) => q.kind)).toEqual(['row-selection', 'day-mapping', 'token-meaning']);

    const onComplete = vi.fn();
    renderPanel(questions, null, unknownSelector, onComplete, () => {}, {
      items: [],
      context: { month: 7, year: 2026 },
      table,
    });

    // Pick the row, confirm the anchor day, classify ZZ as rest.
    fireEvent.click(screen.getByText('Ana Martinez'));
    fireEvent.click(screen.getByText('Sí'));
    fireEvent.click(screen.getByText('Descanso'));
    fireEvent.click(screen.getByText('Aplicar y continuar'));

    expect(onComplete).toHaveBeenCalledTimes(1);
    const result = onComplete.mock.calls[0][0] as AssistantCompletion;
    expect(result.shifts.map((shift) => ({ date: shift.date, type: shift.shiftType }))).toEqual([
      { date: '2026-08-01', type: 'Regular' },
      { date: '2026-08-02', type: 'Libre' },
      { date: '2026-08-03', type: 'Libre' },
    ]);

    const profiles = loadFormatProfiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0].tabular).toEqual({
      dateColumnIndex: null,
      employeeColumnIndex: 0,
      valueColumnIndices: [1, 2, 3],
    });
    expect(profiles[0].dayColumnMap).toEqual({ 1: 1 });
    const serialized = JSON.stringify(profiles[0]);
    for (const pii of ['Ana', 'Martinez', 'Carlos', 'Ruiz']) {
      expect(serialized.includes(pii)).toBe(false);
    }
  });
});
