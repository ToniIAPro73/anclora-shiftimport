// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import '@testing-library/jest-dom/vitest';
import { setupLocalStorageMock } from './test-utils/local-storage';
import { I18nProvider } from './lib/i18n-react';
import { ThemeProvider } from './lib/theme-react';
import * as session from './lib/session';
import * as remote from './lib/remote';
import { SessionInfo } from './lib/session';
import { RemoteArea, RemoteEmployee } from './lib/remote';
import App from './App';

vi.mock('./lib/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/session')>();
  return { ...actual, fetchResolvedSession: vi.fn(), fetchSession: vi.fn() };
});

vi.mock('./lib/remote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/remote')>();
  return { ...actual, listRemoteEmployees: vi.fn(), loadRemoteShifts: vi.fn(), loadRemoteTodayShifts: vi.fn(), listRemoteAreas: vi.fn(), listRemoteScheduleVersions: vi.fn(), listRemoteEmployeeIdsWithShiftsInArea: vi.fn() };
});

const mockedFetchResolvedSession = vi.mocked(session.fetchResolvedSession);
const mockedListRemoteEmployees = vi.mocked(remote.listRemoteEmployees);
const mockedLoadRemoteShifts = vi.mocked(remote.loadRemoteShifts);
const mockedLoadRemoteTodayShifts = vi.mocked(remote.loadRemoteTodayShifts);
const mockedListRemoteAreas = vi.mocked(remote.listRemoteAreas);
const mockedListRemoteScheduleVersions = vi.mocked(remote.listRemoteScheduleVersions);
const mockedHistoricalRoster = vi.mocked(remote.listRemoteEmployeeIdsWithShiftsInArea);

setupLocalStorageMock();
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mockedLoadRemoteTodayShifts.mockResolvedValue([]);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  mockedListRemoteScheduleVersions.mockResolvedValue([]);
  mockedHistoricalRoster.mockResolvedValue([]);
});

const adminSession: SessionInfo = {
  user: { id: 'user-admin', email: 'admin@test.com', displayName: 'Admin' },
  organizationId: 'org-1',
  role: 'ADMIN',
  employeeId: null,
  memberships: [{ organizationId: 'org-1', organizationName: 'Org', role: 'ADMIN' }],
};

const area = (over: Partial<RemoteArea> = {}): RemoteArea => ({
  id: 'area-n',
  name: 'Norte',
  code: null,
  active: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

const employees: RemoteEmployee[] = [
  { id: 'emp-a', organizationId: 'org-1', externalEmployeeId: null, name: 'Employee A', userId: null, areaId: 'area-n', status: 'active' },
  { id: 'emp-b', organizationId: 'org-1', externalEmployeeId: null, name: 'Employee B', userId: null, areaId: 'area-s', status: 'active' },
  { id: 'emp-c', organizationId: 'org-1', externalEmployeeId: null, name: 'Employee C', userId: null, areaId: null, status: 'active' },
];

function renderApp(strictMode = false) {
  window.history.pushState({}, '', '/app');
  const app = (
    <ThemeProvider>
      <I18nProvider>
        <App />
      </I18nProvider>
    </ThemeProvider>
  );
  return render(strictMode ? <StrictMode>{app}</StrictMode> : app);
}

async function openContext() {
  await waitFor(() => expect(screen.getByTestId('calendar-toolbar')).toBeTruthy());
}

describe('App — area context (dashboard)', () => {
  it('shares the session bootstrap and loads owner areas with the roster in parallel under StrictMode', async () => {
    mockedFetchResolvedSession.mockResolvedValue({ session: adminSession, needsOrgChoice: false });
    let resolveShifts!: (value: Awaited<ReturnType<typeof remote.loadRemoteShifts>>) => void;
    mockedLoadRemoteShifts.mockReturnValue(new Promise((resolve) => { resolveShifts = resolve; }));

    let resolveAreas!: (value: RemoteArea[]) => void;
    let resolveEmployees!: (value: RemoteEmployee[]) => void;
    mockedListRemoteAreas.mockReturnValue(new Promise((resolve) => { resolveAreas = resolve; }));
    mockedListRemoteEmployees.mockReturnValue(new Promise((resolve) => { resolveEmployees = resolve; }));

    renderApp(true);
    await waitFor(() => {
      expect(mockedFetchResolvedSession).toHaveBeenCalledTimes(1);
      expect(mockedListRemoteAreas).toHaveBeenCalledTimes(1);
      expect(mockedListRemoteEmployees).toHaveBeenCalledTimes(1);
    });

    resolveAreas([]);
    resolveEmployees(employees);
    await waitFor(() => {
      expect(screen.getByTestId('app-shell')).toBeTruthy();
      expect(screen.getByTestId('calendar-bootstrap-loading')).toBeTruthy();
    });
    expect(screen.getByTestId('sidebar-team')).toBeTruthy();
    resolveShifts([]);
    await waitFor(() => expect(screen.queryByTestId('calendar-bootstrap-loading')).toBeNull());
  });

  it('0 areas: no area selector nor context, everything organization-scoped', async () => {
    mockedFetchResolvedSession.mockResolvedValue({ session: adminSession, needsOrgChoice: false });
    mockedListRemoteEmployees.mockResolvedValue(employees);
    mockedListRemoteAreas.mockResolvedValue([]);
    mockedLoadRemoteShifts.mockResolvedValue([]);

    renderApp();

    await openContext();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Empleado:' })).toBeTruthy());
    expect(screen.queryByText('Área')).toBeNull();
    // The employee selector still lists the full org roster.
    fireEvent.click(screen.getByRole('button', { name: 'Empleado:' }));
    const options = screen.getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual(['Employee A', 'Employee B', 'Employee C']);
  });

  it('1 area: the area name is shown as context text, never a dropdown, and the roster is narrowed to it', async () => {
    mockedFetchResolvedSession.mockResolvedValue({ session: adminSession, needsOrgChoice: false });
    mockedListRemoteEmployees.mockResolvedValue(employees);
    mockedListRemoteAreas.mockResolvedValue([area()]);
    mockedLoadRemoteShifts.mockResolvedValue([]);

    renderApp();

    await openContext();
    await waitFor(() => expect(screen.getByTestId('app-shell-context-area')).toBeTruthy());
    expect(screen.getByTestId('app-shell-context-area')).toHaveTextContent('Norte');
    // No area dropdown — the only combobox trigger is the employee selector.
    expect(screen.queryByRole('button', { name: 'Área' })).toBeNull();
    expect(screen.queryByTestId('app-shell-main-context')).toBeNull();

    // Only the area's employees are offered (Employee B/C are out of scope).
    fireEvent.click(screen.getByRole('button', { name: 'Empleado:' }));
    const options = screen.getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual(['Employee A']);
  });

  it('2+ areas: no "Toda la empresa" option; defaults to first area and filters by selected area', async () => {
    mockedFetchResolvedSession.mockResolvedValue({ session: adminSession, needsOrgChoice: false });
    mockedListRemoteEmployees.mockResolvedValue(employees);
    mockedListRemoteAreas.mockResolvedValue([area(), area({ id: 'area-s', name: 'Sur' })]);
    mockedLoadRemoteShifts.mockResolvedValue([]);

    renderApp();

    await openContext();
    await waitFor(() => expect(screen.getByTestId('calendar-area-filter')).toBeTruthy());
    // Default: first active area (Norte), never "Toda la empresa".
    expect(screen.getByRole('button', { name: 'Área' }).textContent).toContain('Norte');
    fireEvent.click(screen.getByRole('button', { name: 'Área' }));
    const areaOptions = screen.getAllByRole('option').map((option) => option.textContent);
    expect(areaOptions).toEqual(['Norte', 'Sur', '(Sin áreas)']);
    // Few options: no search box.
    expect(screen.queryByPlaceholderText('Buscar área…')).toBeNull();

    // Switch to Sur and verify working employee switches to emp-b.
    fireEvent.click(screen.getByRole('option', { name: 'Sur' }));
    await waitFor(() => expect(mockedLoadRemoteShifts).toHaveBeenCalledWith('emp-b', 'area-s'));

    fireEvent.click(screen.getByRole('button', { name: 'Empleado:' }));
    const options = screen.getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual(['Employee B']);
  });

  it('2+ areas: "(Sin áreas)" shows only employees without area assignments (not the whole company)', async () => {
    mockedFetchResolvedSession.mockResolvedValue({ session: adminSession, needsOrgChoice: false });
    mockedListRemoteEmployees.mockResolvedValue(employees);
    mockedListRemoteAreas.mockResolvedValue([area(), area({ id: 'area-s', name: 'Sur' })]);
    mockedLoadRemoteShifts.mockResolvedValue([]);

    renderApp();

    await openContext();
    await waitFor(() => expect(screen.getByTestId('calendar-area-filter')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Área' }));
    fireEvent.click(screen.getByRole('option', { name: '(Sin áreas)' }));
    // Shifts are filtered by their OWN area: area_id IS NULL ("__none__"), not "every area".
    await waitFor(() => expect(mockedLoadRemoteShifts).toHaveBeenCalledWith('emp-c', '__none__'));
    expect(screen.getByRole('button', { name: 'Área' }).textContent).toContain('(Sin áreas)');

    fireEvent.click(screen.getByRole('button', { name: 'Empleado:' }));
    const options = screen.getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual(['Employee C']);
  });

  it('2+ areas: "(Sin áreas)" also lists employees with no-area shifts in the month although they now belong to areas', async () => {
    mockedFetchResolvedSession.mockResolvedValue({ session: adminSession, needsOrgChoice: false });
    mockedListRemoteEmployees.mockResolvedValue(employees);
    mockedListRemoteAreas.mockResolvedValue([area(), area({ id: 'area-s', name: 'Sur' })]);
    mockedLoadRemoteShifts.mockResolvedValue([]);
    // emp-a belongs to Norte today but has historical shifts without area this month.
    mockedHistoricalRoster.mockImplementation(async (areaId) => (areaId === '__none__' ? ['emp-a'] : []));

    renderApp();

    await openContext();
    await waitFor(() => expect(screen.getByTestId('calendar-area-filter')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Área' }));
    fireEvent.click(screen.getByRole('option', { name: '(Sin áreas)' }));
    await waitFor(() => expect(mockedHistoricalRoster).toHaveBeenCalledWith('__none__', expect.stringMatching(/^\d{4}-\d{2}-01$/), expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)));

    fireEvent.click(screen.getByRole('button', { name: 'Empleado:' }));
    await waitFor(() => {
      const options = screen.getAllByRole('option').map((option) => option.textContent);
      expect(options).toEqual(['Employee A', 'Employee C']);
    });
    // Historical shifts are visible, but no NEW no-area shift for someone who now belongs to an area.
    fireEvent.click(screen.getByRole('option', { name: 'Employee A' }));
    await waitFor(() => expect(mockedLoadRemoteShifts).toHaveBeenCalledWith('emp-a', '__none__'));
    await waitFor(() => expect((document.querySelector('.month-day-add-button') as HTMLButtonElement | null)?.disabled).toBe(true));
  });

  it('no active areas: the area filter is not rendered', async () => {
    mockedFetchResolvedSession.mockResolvedValue({ session: adminSession, needsOrgChoice: false });
    mockedListRemoteEmployees.mockResolvedValue(employees);
    mockedListRemoteAreas.mockResolvedValue([area({ active: false }), area({ id: 'area-s', name: 'Sur', active: false })]);
    mockedLoadRemoteShifts.mockResolvedValue([]);

    renderApp();

    await openContext();
    await waitFor(() => expect(mockedLoadRemoteShifts).toHaveBeenCalled());
    expect(screen.queryByTestId('calendar-area-filter')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Área' })).toBeNull();
  });

  it('2+ areas: OWNER who is also an employee defaults to their primary area and cannot create shifts in an empty area', async () => {
    const ownerAsEmployeeSession = { ...adminSession, role: 'OWNER' as const, employeeId: 'emp-b' };
    mockedFetchResolvedSession.mockResolvedValue({ session: ownerAsEmployeeSession, needsOrgChoice: false });
    mockedListRemoteEmployees.mockResolvedValue(employees);
    mockedListRemoteAreas.mockResolvedValue([area(), area({ id: 'area-s', name: 'Sur' }), area({ id: 'area-empty', name: 'Vacía' })]);
    mockedLoadRemoteShifts.mockResolvedValue([]);

    renderApp();

    await openContext();
    await waitFor(() => expect(screen.getByTestId('calendar-area-filter')).toBeTruthy());
    // Primary area of emp-b (Sur) is selected by default and listed first.
    expect(screen.getByRole('button', { name: 'Área' }).textContent).toContain('Sur');

    // Switch to empty area: placeholder is shown and creation is disabled even though OWNER has session.employeeId.
    fireEvent.click(screen.getByRole('button', { name: 'Área' }));
    fireEvent.click(screen.getByRole('option', { name: 'Vacía' }));
    await waitFor(() => expect(screen.getByTestId('calendar-employee-placeholder')).toBeTruthy());
    expect(screen.queryByTestId('sidebar-add-shift')).toBeNull();
    const firstAddBtn = document.querySelector('.month-day-add-button') as HTMLButtonElement | null;
    expect(firstAddBtn?.disabled).toBe(true);
  });

  it('EMPLOYEE role: enters the shared shell without an area selector or team context', async () => {
    mockedFetchResolvedSession.mockResolvedValue({
      session: { ...adminSession, role: 'EMPLOYEE', employeeId: 'emp-a', memberships: [{ ...adminSession.memberships[0], role: 'EMPLOYEE' }] },
      needsOrgChoice: false,
    });
    mockedListRemoteEmployees.mockResolvedValue(employees);
    mockedListRemoteAreas.mockResolvedValue([area(), area({ id: 'area-s', name: 'Sur' })]);
    mockedLoadRemoteShifts.mockResolvedValue([]);

    renderApp();

    await waitFor(() => expect(screen.getByTestId('app-shell')).toBeTruthy());
    expect(screen.getByTestId('calendar-employee-readonly')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Área' })).toBeNull();
    expect(screen.getByTestId('app-shell-context-area')).toHaveTextContent('Norte');
    expect(screen.queryByTestId('calendar-area-filter')).toBeNull();
  });

  it('OWNER has the multi-area filter while preserving the effective area in the TopBar', async () => {
    mockedFetchResolvedSession.mockResolvedValue({
      session: { ...adminSession, role: 'OWNER', memberships: [{ ...adminSession.memberships[0], role: 'OWNER' }] },
      needsOrgChoice: false,
    });
    mockedListRemoteEmployees.mockResolvedValue(employees);
    mockedListRemoteAreas.mockResolvedValue([area(), area({ id: 'area-s', name: 'Sur' })]);
    mockedLoadRemoteShifts.mockResolvedValue([]);

    renderApp();

    await waitFor(() => expect(screen.getByTestId('calendar-area-filter')).toBeTruthy());
    expect(screen.getByTestId('app-shell-context-area')).toHaveTextContent('Norte');
  });

  it('PLANNER is limited to its scoped active area and cannot choose another area', async () => {
    mockedFetchResolvedSession.mockResolvedValue({
      session: {
        ...adminSession,
        role: 'PLANNER',
        employeeId: null,
        memberships: [{ ...adminSession.memberships[0], role: 'PLANNER', scopedAreaId: 'area-n' }],
      },
      needsOrgChoice: false,
    });
    mockedListRemoteEmployees.mockResolvedValue(employees);
    mockedListRemoteAreas.mockResolvedValue([area(), area({ id: 'area-s', name: 'Sur' })]);
    mockedLoadRemoteShifts.mockResolvedValue([]);

    renderApp();

    await waitFor(() => expect(screen.getByTestId('calendar-toolbar')).toBeTruthy());
    expect(screen.getByTestId('app-shell-context-area')).toHaveTextContent('Norte');
    expect(screen.queryByTestId('calendar-area-filter')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Empleado:' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Employee A']);
  });

  it('excludes Employees assigned to an inactive area from operational filters', async () => {
    mockedFetchResolvedSession.mockResolvedValue({ session: adminSession, needsOrgChoice: false });
    mockedListRemoteEmployees.mockResolvedValue(employees);
    mockedListRemoteAreas.mockResolvedValue([area(), area({ id: 'area-s', name: 'Sur', active: false })]);
    mockedLoadRemoteShifts.mockResolvedValue([]);

    renderApp();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Empleado:' })).toBeTruthy());
    expect(screen.queryByText('Sur')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Empleado:' }));
    expect(screen.queryByRole('option', { name: 'Employee B' })).toBeNull();
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Employee A']);
  });
});
