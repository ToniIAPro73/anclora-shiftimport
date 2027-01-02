// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { setupLocalStorageMock } from '../../test-utils/local-storage';
import { I18nProvider } from '../../lib/i18n-react';
import { Shift } from '../../lib/types';
import * as remote from '../../lib/remote';
import { ShiftModal } from './ShiftModal';

setupLocalStorageMock();
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
});

vi.mock('../../lib/remote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/remote')>();
  return {
    ...actual,
    acknowledgeRemoteShift: vi.fn(),
  };
});

const mockedAcknowledge = vi.mocked(remote.acknowledgeRemoteShift);

const publishedShift: Shift = {
  id: 'shift-pub-1',
  date: '2026-09-15',
  startTime: '08:00',
  endTime: '16:00',
  location: 'Edificio Norte',
  origin: 'IMP',
  employeeId: 'emp-self',
  acknowledgementStatus: 'PENDING',
};

const draftManualShift: Shift = {
  id: 'shift-man-1',
  date: '2026-09-15',
  startTime: '08:00',
  endTime: '16:00',
  location: 'Edificio Norte',
  origin: 'MAN',
  employeeId: 'emp-self',
};

describe('ShiftModal close consistency', () => {
  it('renders the close button in the shared dialog shell', () => {
    render(
      <I18nProvider>
        <ShiftModal isOpen editingShift={null} onClose={() => {}} onSave={() => {}} />
      </I18nProvider>,
    );
    const closeButton = screen.getByLabelText('Cerrar');
    expect(closeButton.closest('[role="dialog"]')).toBeTruthy();
    expect(closeButton.closest('[role="dialog"]')?.getAttribute('aria-modal')).toBe('true');
  });

  it('closes on Escape', () => {
    const onClose = vi.fn();
    render(
      <I18nProvider>
        <ShiftModal isOpen editingShift={null} onClose={onClose} onSave={() => {}} />
      </I18nProvider>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('hides time inputs for Libre, clears residual hours on save, and restores hours when switching back to Regular', () => {
    const onSave = vi.fn();
    render(
      <I18nProvider>
        <ShiftModal isOpen editingShift={null} defaultDate="2027-01-29" onClose={() => {}} onSave={onSave} />
      </I18nProvider>,
    );

    const startInput = screen.getByLabelText(/Hora inicio/i) as HTMLInputElement;
    const endInput = screen.getByLabelText(/Hora fin/i) as HTMLInputElement;
    fireEvent.change(startInput, { target: { value: '09:30' } });
    fireEvent.change(endInput, { target: { value: '17:30' } });

    // Switch type to Libre via the SearchableSelect.
    fireEvent.click(screen.getByRole('button', { name: /^Tipo$/i }));
    fireEvent.click(screen.getByRole('option', { name: /Día libre/i }));

    expect(screen.queryByLabelText(/Hora inicio/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Hora fin/i)).not.toBeInTheDocument();

    // Switch back to Regular: previous timed hours are restored.
    fireEvent.click(screen.getByRole('button', { name: /^Tipo$/i }));
    fireEvent.click(screen.getByRole('option', { name: /^Regular$/i }));
    expect((screen.getByLabelText(/Hora inicio/i) as HTMLInputElement).value).toBe('09:30');
    expect((screen.getByLabelText(/Hora fin/i) as HTMLInputElement).value).toBe('17:30');

    // Switch back to Libre and confirm: payload has empty times.
    fireEvent.click(screen.getByRole('button', { name: /^Tipo$/i }));
    fireEvent.click(screen.getByRole('option', { name: /Día libre/i }));
    fireEvent.click(screen.getByRole('button', { name: /Confirmar|Guardar/i }));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0]).toMatchObject({
      date: '2027-01-29',
      location: 'Libre',
      startTime: '',
      endTime: '',
    });
  });
});

describe('ShiftModal acknowledgement connection (UXR-F3-M03 / CX-F06)', () => {
  it('displays reception status and authorized action for SELF employee on published shift', () => {
    render(
      <I18nProvider>
        <ShiftModal
          isOpen
          editingShift={publishedShift}
          sessionRole="EMPLOYEE"
          currentEmployeeId="emp-self"
          onClose={() => {}}
          onSave={() => {}}
        />
      </I18nProvider>,
    );

    // Shows published pill and pending acknowledgement status
    expect(screen.getByText('Publicado')).toBeInTheDocument();
    expect(screen.getByTestId('ack-status-pill')).toHaveTextContent('Pendiente de confirmar');

    // Shows acknowledge action button
    const ackBtn = screen.getByTestId('shift-acknowledge-button');
    expect(ackBtn).toBeInTheDocument();
    expect(ackBtn).toHaveTextContent('Confirmar recepción');

    // Does NOT allow editing schedule: Save and Delete buttons are absent
    expect(screen.queryByRole('button', { name: /^Guardar$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Eliminar/i })).not.toBeInTheDocument();
  });

  it('does NOT expose acknowledgement action for ADMIN (strictly gated to SELF scope)', () => {
    render(
      <I18nProvider>
        <ShiftModal
          isOpen
          editingShift={publishedShift}
          sessionRole="ADMIN"
          currentEmployeeId="emp-admin"
          onClose={() => {}}
          onSave={() => {}}
        />
      </I18nProvider>,
    );

    expect(screen.queryByTestId('shift-acknowledge-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ack-status-pill')).not.toBeInTheDocument();
  });

  it('does NOT expose acknowledgement action when employeeId does not match (not own shift)', () => {
    render(
      <I18nProvider>
        <ShiftModal
          isOpen
          editingShift={publishedShift}
          sessionRole="EMPLOYEE"
          currentEmployeeId="emp-other"
          onClose={() => {}}
          onSave={() => {}}
        />
      </I18nProvider>,
    );

    expect(screen.queryByTestId('shift-acknowledge-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ack-status-pill')).not.toBeInTheDocument();
  });

  it('does NOT expose acknowledgement action for draft/manual shift (origin MAN)', () => {
    render(
      <I18nProvider>
        <ShiftModal
          isOpen
          editingShift={draftManualShift}
          sessionRole="EMPLOYEE"
          currentEmployeeId="emp-self"
          onClose={() => {}}
          onSave={() => {}}
        />
      </I18nProvider>,
    );

    expect(screen.queryByTestId('shift-acknowledge-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ack-status-pill')).not.toBeInTheDocument();
  });
});

describe('ShiftModal failure and retry without duplicate action (UXR-F3-M04 / CX-F06)', () => {
  it('disables button during saving to prevent duplicate actions, and transitions to acknowledged on success', async () => {
    let resolvePromise!: (val: { status: 'ACKNOWLEDGED'; acknowledgedAt: string }) => void;
    const pendingPromise = new Promise<{ status: 'ACKNOWLEDGED'; acknowledgedAt: string }>((res) => {
      resolvePromise = res;
    });
    mockedAcknowledge.mockReturnValue(pendingPromise);

    const onAcknowledged = vi.fn();
    render(
      <I18nProvider>
        <ShiftModal
          isOpen
          editingShift={publishedShift}
          sessionRole="EMPLOYEE"
          currentEmployeeId="emp-self"
          onClose={() => {}}
          onSave={() => {}}
          onAcknowledged={onAcknowledged}
        />
      </I18nProvider>,
    );

    const ackBtn = screen.getByTestId('shift-acknowledge-button');
    fireEvent.click(ackBtn);

    // In flight: button disabled and showing saving copy
    expect(ackBtn).toBeDisabled();
    expect(ackBtn).toHaveAttribute('aria-busy', 'true');
    expect(ackBtn).toHaveTextContent('Guardando…');

    // Clicking again while saving does nothing
    fireEvent.click(ackBtn);
    expect(mockedAcknowledge).toHaveBeenCalledTimes(1);

    // Resolve successfully
    resolvePromise({ status: 'ACKNOWLEDGED', acknowledgedAt: '2026-09-15T12:00:00Z' });
    await waitFor(() => {
      expect(screen.getByTestId('ack-status-pill')).toHaveTextContent('Turno reconocido');
      expect(screen.getByTestId('ack-success-msg')).toHaveTextContent('Turno reconocido');
    });

    expect(onAcknowledged).toHaveBeenCalledWith('shift-pub-1', '2026-09-15T12:00:00Z');
  });

  it('preserves shift, displays visible error, and allows explicit retry on failure', async () => {
    mockedAcknowledge.mockRejectedValueOnce(new Error('Network failure'));

    render(
      <I18nProvider>
        <ShiftModal
          isOpen
          editingShift={publishedShift}
          sessionRole="EMPLOYEE"
          currentEmployeeId="emp-self"
          onClose={() => {}}
          onSave={() => {}}
        />
      </I18nProvider>,
    );

    const ackBtn = screen.getByTestId('shift-acknowledge-button');
    fireEvent.click(ackBtn);

    // Error appears
    await waitFor(() => {
      expect(screen.getByTestId('ack-error-msg')).toHaveTextContent('No se pudo confirmar el turno. Inténtalo de nuevo.');
    });

    // Button is re-enabled for retry
    expect(ackBtn).not.toBeDisabled();

    // Now mock success on retry
    mockedAcknowledge.mockResolvedValueOnce({
      status: 'ACKNOWLEDGED',
      acknowledgedAt: '2026-09-15T12:05:00Z',
    });

    fireEvent.click(ackBtn);

    await waitFor(() => {
      expect(screen.getByTestId('ack-status-pill')).toHaveTextContent('Turno reconocido');
    });

    expect(mockedAcknowledge).toHaveBeenCalledTimes(2);
  });

  it('preserves dates and hours when selecting Ausencia type in add shift form', () => {
    const onSave = vi.fn();

    const { container } = render(
      <I18nProvider>
        <ShiftModal
          isOpen
          editingShift={null}
          defaultDate="2026-09-14"
          onClose={() => {}}
          onSave={onSave}
        />
      </I18nProvider>,
    );

    const dateInput = container.querySelector('input[type="date"]') as HTMLInputElement;
    const timeInputs = container.querySelectorAll('input[type="time"]');
    const startInput = timeInputs[0] as HTMLInputElement;
    const endInput = timeInputs[1] as HTMLInputElement;

    // Change inputs
    fireEvent.change(dateInput, { target: { value: '2026-09-14' } });
    fireEvent.change(startInput, { target: { value: '13:00' } });
    fireEvent.change(endInput, { target: { value: '14:30' } });

    expect(startInput.value).toBe('13:00');
    expect(endInput.value).toBe('14:30');

    // Select the canonical timed absence type from the dropdown
    const typeSelect = screen.getByLabelText('Tipo');
    fireEvent.click(typeSelect);

    fireEvent.click(screen.getByText('Ausencia'));

    // Inputs must NOT be wiped!
    expect(startInput.value).toBe('13:00');
    expect(endInput.value).toBe('14:30');
    expect(dateInput.value).toBe('2026-09-14');

    // Click confirm / save button
    const saveBtn = screen.getByRole('button', { name: /Confirmar/i });
    fireEvent.click(saveBtn);

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        date: '2026-09-14',
        startTime: '13:00',
        endTime: '14:30',
        location: 'Ausencia',
      }),
    );
  });

  it('saves a day off without hours even when the form had hours', () => {
    const onSave = vi.fn();
    render(
      <I18nProvider>
        <ShiftModal isOpen editingShift={null} defaultDate="2026-12-16" onClose={() => {}} onSave={onSave} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByLabelText('Tipo'));
    fireEvent.click(screen.getByText('Día libre'));
    fireEvent.click(screen.getByRole('button', { name: /Confirmar/i }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ date: '2026-12-16', startTime: '', endTime: '' }));
  });

  it('does not auto-focus the date picker when adding or editing a shift for a specific day', () => {
    const { rerender } = render(
      <I18nProvider>
        <ShiftModal isOpen editingShift={null} defaultDate="2027-01-13" onClose={() => {}} onSave={() => {}} />
      </I18nProvider>,
    );
    expect(document.activeElement).not.toBe(document.querySelector('input[type="date"]'));

    rerender(
      <I18nProvider>
        <ShiftModal isOpen editingShift={draftManualShift} onClose={() => {}} onSave={() => {}} />
      </I18nProvider>,
    );
    expect(document.activeElement).not.toBe(document.querySelector('input[type="date"]'));
  });
});

describe('ShiftModal mobile layout contract', () => {
  const renderForm = (props: Partial<React.ComponentProps<typeof ShiftModal>> = {}) => render(
    <I18nProvider>
      <ShiftModal isOpen editingShift={null} onClose={vi.fn()} onSave={vi.fn()} sessionRole="OWNER" {...props} />
    </I18nProvider>,
  );

  it('associates every visible label with its field', () => {
    renderForm();
    const date = document.querySelector('input[type="date"]') as HTMLInputElement;
    const [start, end] = Array.from(document.querySelectorAll('input[type="time"]')) as HTMLInputElement[];
    for (const input of [date, start, end]) {
      expect(input.id).not.toBe('');
      expect(document.querySelector(`label[for="${input.id}"]`)).not.toBeNull();
    }
  });

  it('uses the responsive 24-hour clock and keyboard selector on touch devices for both fields', async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({ matches: true, media: '(pointer: coarse)', addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
    const onSave = vi.fn();
    try {
      renderForm({ onSave });
      const start = await screen.findByTestId(/-start-trigger$/);
      const end = await screen.findByTestId(/-end-trigger$/);
      expect(document.querySelectorAll('.shift-time-picker__trigger')).toHaveLength(2);
      expect(document.querySelectorAll('.shift-modal__times input[type="text"]')).toHaveLength(0);

      fireEvent.click(start);
      expect(screen.getByRole('group', { name: 'Reloj, Hora' })).toBeVisible();
      expect(screen.getByRole('button', { name: 'Hora 23' })).toBeVisible();
      for (const label of ['Teclado', 'Borrar', 'Cancelar', 'Establecer']) {
        expect(screen.getByRole('button', { name: label })).toBeVisible();
      }

      fireEvent.click(screen.getByRole('button', { name: 'Teclado' }));
      expect(screen.getByRole('group', { name: 'Teclado' })).toBeVisible();
      for (const label of ['Reloj', 'Borrar', 'Cancelar', 'Establecer']) {
        expect(screen.getByRole('button', { name: label })).toBeVisible();
      }
      const [hourInput, minuteInput] = screen.getAllByRole('textbox');
      fireEvent.change(hourInput, { target: { value: '25' } });
      fireEvent.change(minuteInput, { target: { value: '69' } });
      fireEvent.click(screen.getByRole('button', { name: 'Establecer' }));
      expect(document.querySelector('.shift-time-picker__error')).toBeVisible();

      fireEvent.change(hourInput, { target: { value: '7' } });
      fireEvent.change(minuteInput, { target: { value: '30' } });
      fireEvent.click(screen.getByRole('button', { name: 'Establecer' }));
      expect(start).toHaveTextContent('07:30');

      fireEvent.click(end);
      fireEvent.click(screen.getByRole('button', { name: 'Hora 22' }));
      fireEvent.click(screen.getByRole('button', { name: 'Minuto 55' }));
      expect(screen.getByRole('button', { name: 'Borrar' })).toBeVisible();
      expect(screen.getByRole('button', { name: 'Cancelar' })).toBeVisible();
      expect(screen.getByRole('button', { name: 'Establecer' })).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Establecer' }));
      expect(end).toHaveTextContent('22:55');

      fireEvent.click(document.querySelector('.shift-modal__confirm') as HTMLElement);
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ startTime: '07:30', endTime: '22:55' }));
    } finally {
      cleanup();
      if (originalMatchMedia) {
        Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
      } else {
        Reflect.deleteProperty(window, 'matchMedia');
      }
    }
  });

  it('uses the same clock picker when editing and clears a selected time', async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({ matches: true, media: '(pointer: coarse)', addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
    const onSave = vi.fn();
    try {
      renderForm({ editingShift: draftManualShift, onSave });
      const start = await screen.findByTestId(/-start-trigger$/);
      fireEvent.click(start);
      fireEvent.click(screen.getByRole('button', { name: 'Borrar' }));
      expect(start).toHaveTextContent('--:--');

      fireEvent.click(start);
      fireEvent.click(screen.getByRole('button', { name: 'Hora 09' }));
      fireEvent.click(screen.getByRole('button', { name: 'Minuto 20' }));
      fireEvent.click(screen.getByRole('button', { name: 'Establecer' }));
      expect(start).toHaveTextContent('09:20');

      fireEvent.click(document.querySelector('.shift-modal__confirm') as HTMLElement);
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: draftManualShift.id, startTime: '09:20' }));
    } finally {
      cleanup();
      if (originalMatchMedia) {
        Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
      } else {
        Reflect.deleteProperty(window, 'matchMedia');
      }
    }
  });

  it('keeps both time fields in a wrapping grid that can fall back to one column', () => {
    renderForm();
    const times = document.querySelector('.shift-modal__times');
    expect(times).not.toBeNull();
    expect(times!.querySelectorAll('input[type="time"]')).toHaveLength(2);
  });

  it('puts the confirm action in the modal footer, outside the scrolling body', () => {
    renderForm();
    const confirm = document.querySelector('.shift-modal__confirm') as HTMLElement;
    expect(confirm).not.toBeNull();
    expect(confirm.closest('.shift-modal__body')).toBeNull();
    expect(document.querySelector('.shift-modal__body')).not.toBeNull();
  });

  it('shows a save/validation error inside the modal as an alert', () => {
    renderForm({ feedback: 'Faltan horas' });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Faltan horas');
    expect(alert.closest('.shift-modal__body')).not.toBeNull();
  });

  it('calls onSave with the form data from the footer button', () => {
    const onSave = vi.fn();
    renderForm({ onSave });
    fireEvent.click(document.querySelector('.shift-modal__confirm') as HTMLElement);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('keeps «Delete» available when editing, next to the confirm action', () => {
    const onDelete = vi.fn();
    renderForm({ editingShift: draftManualShift, onDelete });
    const del = document.querySelector('.shift-modal__delete') as HTMLElement;
    expect(del).not.toBeNull();
    fireEvent.click(del);
    expect(onDelete).toHaveBeenCalledWith('shift-man-1');
  });
});
