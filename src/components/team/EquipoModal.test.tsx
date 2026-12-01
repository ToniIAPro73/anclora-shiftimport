// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { I18nProvider } from '../../lib/i18n-react';
import * as remote from '../../lib/remote';
import type { RemoteArea, RemoteEmployee, RemoteMember } from '../../lib/remote';
import { EquipoModal } from './EquipoModal';

vi.mock('../../lib/remote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/remote')>();
  return {
    ...actual,
    listRemoteMembers: vi.fn(),
    createRemoteAccessInvitation: vi.fn(),
    listRemoteAccessDirectory: vi.fn(),
    resendRemoteAccessInvitation: vi.fn(),
    revokeRemoteAccessInvitation: vi.fn(),
    updateRemoteMemberRole: vi.fn(),
    removeRemoteMember: vi.fn(),
    createRemoteEmployee: vi.fn(),
    transferRemoteOwnership: vi.fn(),
    listRemoteAreas: vi.fn(),
    createRemoteArea: vi.fn(),
    updateRemoteArea: vi.fn(),
    bulkMoveRemoteEmployeesArea: vi.fn(),
    updateRemoteEmployee: vi.fn(),
    bulkAddRemoteMembers: vi.fn(),
  };
});

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mockedListRemoteAreas.mockResolvedValue(areasFixture);
});

const mockedListRemoteMembers = vi.mocked(remote.listRemoteMembers);
const mockedListRemoteAccessDirectory = vi.mocked(remote.listRemoteAccessDirectory);
const mockedCreateRemoteAccessInvitation = vi.mocked(remote.createRemoteAccessInvitation);
const mockedUpdateRemoteMemberRole = vi.mocked(remote.updateRemoteMemberRole);
const mockedRemoveRemoteMember = vi.mocked(remote.removeRemoteMember);
const mockedTransferRemoteOwnership = vi.mocked(remote.transferRemoteOwnership);
const mockedListRemoteAreas = vi.mocked(remote.listRemoteAreas);
const mockedCreateRemoteArea = vi.mocked(remote.createRemoteArea);
const mockedUpdateRemoteArea = vi.mocked(remote.updateRemoteArea);
const mockedBulkMoveRemoteEmployeesArea = vi.mocked(remote.bulkMoveRemoteEmployeesArea);
const mockedUpdateRemoteEmployee = vi.mocked(remote.updateRemoteEmployee);

const areasFixture: RemoteArea[] = [
  { id: 'area-ops', name: 'Operaciones', code: 'OPS', active: true, createdAt: '2026-01-01' },
  { id: 'area-sec', name: 'Seguridad', code: 'SEC', active: true, createdAt: '2026-01-01' },
];

const membersFixture: RemoteMember[] = [
  {
    userId: 'usr-owner',
    email: 'owner@example.com',
    displayName: 'Alice Owner',
    role: 'OWNER',
  },
  {
    userId: 'usr-admin',
    email: 'admin@example.com',
    displayName: 'Bob Admin',
    role: 'ADMIN',
    employeeId: 'emp-bob',
  },
  {
    userId: 'usr-planner',
    email: 'planner@example.com',
    displayName: 'Charlie Planner',
    role: 'PLANNER',
    plannerScopeType: 'AREAS',
    scopedAreaIds: ['area-ops'],
  },
];

const employeesFixture: RemoteEmployee[] = [
  {
    id: 'emp-bob',
    organizationId: 'org-1',
    name: 'Bob Admin',
    userId: 'usr-admin',
    externalEmployeeId: 'EMP-001',
    areaId: 'area-ops',
    status: 'active',
  },
  {
    id: 'emp-dave',
    organizationId: 'org-1',
    name: 'Dave Worker',
    userId: null,
    externalEmployeeId: 'EMP-002',
    areaId: 'area-sec',
    status: 'pending_access',
  },
];

function renderModal(
  role: 'OWNER' | 'ADMIN' = 'OWNER',
  currentUserId = 'usr-owner',
  areas: RemoteArea[] = areasFixture,
  initialEmployeeId: string | null = null,
  employees: RemoteEmployee[] = employeesFixture,
) {
  const onChanged = vi.fn();
  const onClose = vi.fn();

  render(
    <I18nProvider>
      <EquipoModal
        isOpen
        onClose={onClose}
        employees={employees}
        areas={areas}
        currentUserId={currentUserId}
        currentUserRole={role}
        initialEmployeeId={initialEmployeeId}
        onChanged={onChanged}
      />
    </I18nProvider>,
  );

  return { onChanged, onClose };
}

function renderModalWithParentRerenderOnInput(initialTab: 'personas' | 'assignments' = 'personas') {
  mockedListRemoteMembers.mockResolvedValue(membersFixture);

  function Parent() {
    const [, setRevision] = useState(0);

    return (
      <div onInput={() => setRevision((current) => current + 1)}>
        <EquipoModal
          isOpen
          onClose={() => {}}
          employees={employeesFixture}
          areas={areasFixture}
          currentUserId="usr-owner"
          currentUserRole="OWNER"
          onChanged={() => {}}
          initialTab={initialTab}
        />
      </div>
    );
  }

  render(
    <I18nProvider>
      <Parent />
    </I18nProvider>,
  );
}

describe('EquipoModal — Workspace navigation and tabs', () => {
  it('renders all 4 tabs and defaults to Personas', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    renderModal('OWNER');

    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    expect(screen.getByTestId('tab-personas')).toBeInTheDocument();
    expect(screen.getByTestId('tab-roles')).toBeInTheDocument();
    expect(screen.getByTestId('tab-areas')).toBeInTheDocument();
    expect(screen.getByTestId('tab-assignments')).toBeInTheDocument();

    // Default tab is Personas table
    expect(screen.getByTestId('personas-table')).toBeInTheDocument();
  });

  it('switches between tabs cleanly', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    renderModal('OWNER');

    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    // Switch to Roles tab
    fireEvent.click(screen.getByTestId('tab-roles'));
    expect(screen.getByTestId('roles-table')).toBeInTheDocument();

    // Switch to Areas tab
    fireEvent.click(screen.getByTestId('tab-areas'));
    expect(screen.getByTestId('areas-table')).toBeInTheDocument();

    // Switch to Assignments tab
    fireEvent.click(screen.getByTestId('tab-assignments'));
    expect(screen.getByTestId('assignments-tab')).toBeInTheDocument();
  });
});

describe('EquipoModal — Tab 1: PERSONAS', () => {
  it('preserves Personas search focus when the modal parent rerenders during typing', async () => {
    renderModalWithParentRerenderOnInput('personas');

    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    const searchInput = screen.getByTestId('personas-search');
    searchInput.focus();
    fireEvent.input(searchInput, { target: { value: 'a' } });
    fireEvent.input(searchInput, { target: { value: 'ab' } });
    fireEvent.input(searchInput, { target: { value: 'abc' } });

    expect(searchInput).toHaveValue('abc');
    expect(document.activeElement).toBe(searchInput);
    expect(screen.getByRole('button', { name: 'Cerrar' })).not.toHaveFocus();
  });

  it('displays unified Personas table merging members and unlinked employees', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    renderModal('OWNER');

    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    // Check Alice (member without employee)
    const aliceRow = screen.getByTestId('persona-row-usr-owner');
    expect(aliceRow).toHaveTextContent('Alice Owner');
    expect(aliceRow).toHaveTextContent('Sin ficha de empleado');

    // Check Bob (member linked to employee)
    const bobRow = screen.getByTestId('persona-row-usr-admin');
    expect(bobRow).toHaveTextContent('Bob Admin');
    expect(bobRow).toHaveTextContent('ID: EMP-001');

    // Check Dave (unlinked employee without user account)
    const daveRow = screen.getByTestId('persona-row-emp-emp-dave');
    expect(daveRow).toHaveTextContent('Dave Worker');
    expect(daveRow).toHaveTextContent('Acceso pendiente');
  });

  it('filters personas by search query', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    renderModal('OWNER');

    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    const searchInput = screen.getByTestId('personas-search');
    fireEvent.change(searchInput, { target: { value: 'Dave' } });

    expect(screen.getByText('Dave Worker')).toBeInTheDocument();
    expect(screen.queryByText('Alice Owner')).not.toBeInTheDocument();
    expect(screen.queryByText('Bob Admin')).not.toBeInTheDocument();
  });

  it('renders translated bulk-import CSV labels, never the raw i18n keys', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    renderModal('OWNER');

    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    expect(screen.getByTestId('bulk-import-employees-button')).toHaveTextContent('Importar empleados');
    expect(screen.getByTestId('bulk-import-users-button')).toHaveTextContent('Importar usuarios');
    expect(screen.queryByText('teamWorkspace.importEmployeesCsv')).not.toBeInTheDocument();
    expect(screen.queryByText('teamWorkspace.importUsersCsv')).not.toBeInTheDocument();
  });

  it('runs the 5-step wizard to create a new Persona with access and employee record', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedCreateRemoteAccessInvitation.mockResolvedValue({
      invitation: {
        id: 'inv-new', organizationId: 'org-1', organizationPersonId: 'emp-new', email: 'elena@empresa.com',
        status: 'PENDING', createdAt: '2026-01-01', expiresAt: '2026-01-08', acceptedAt: null, revokedAt: null,
        lastSentAt: '2026-01-01', lastDeliveryAt: '2026-01-01', deliveryStatus: 'SENT', sendAttempts: 1,
      },
      delivery: { status: 'SENT', id: 'delivery-1' },
    });

    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    // Click "Añadir persona"
    fireEvent.click(screen.getByTestId('add-persona-button'));
    expect(screen.getByTestId('add-persona-wizard')).toBeInTheDocument();

    // Step 1: Identidad
    fireEvent.change(screen.getByTestId('wizard-name-input'), { target: { value: 'Elena Gómez' } });
    fireEvent.click(screen.getByTestId('wizard-next-button'));

    // Step 2: Acceso
    fireEvent.change(screen.getByTestId('wizard-email-input'), { target: { value: 'elena@empresa.com' } });
    fireEvent.click(screen.getByTestId('wizard-next-button'));

    // Step 3: Empleo (keep defaults: create employee)
    fireEvent.click(screen.getByTestId('wizard-next-button'));

    // Step 4: Rol y Scope (keep default: EMPLOYEE)
    fireEvent.click(screen.getByTestId('wizard-next-button'));

    // Step 5: Confirmación
    expect(screen.getByText(/Elena Gómez/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('wizard-confirm-button'));

    // Verify calls
    await waitFor(() => {
      expect(mockedCreateRemoteAccessInvitation).toHaveBeenCalledWith(expect.objectContaining({
        displayName: 'Elena Gómez',
        email: 'elena@empresa.com',
        role: 'EMPLOYEE',
        employeeName: 'Elena Gómez',
        locale: 'es',
      }));
    });
    expect(screen.queryByText(/contraseña temporal/i)).not.toBeInTheDocument();
  });

  it('allows revoking access from active member', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedRemoveRemoteMember.mockResolvedValue(undefined);

    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    const revokeBtn = screen.getByTestId('revoke-access-usr-admin');
    fireEvent.click(revokeBtn);

    // Confirm dialog is shown; find confirm button in the dialog
    const confirmButtons = screen.getAllByRole('button', { name: 'Revocar acceso' });
    // The dialog button will be the last one or inside modal-content
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => {
      expect(mockedRemoveRemoteMember).toHaveBeenCalledWith('usr-admin');
    });
  });

  it('revoke dialog shows the exact human copy (no literal i18n keys) and a success confirmation', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedRemoveRemoteMember.mockResolvedValue(undefined);
    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('revoke-access-usr-admin'));

    expect(screen.getByRole('heading', { name: 'Revocar acceso' })).toBeInTheDocument();
    expect(screen.getByText('Bob Admin dejará de poder entrar en esta organización. Su ficha de empleado y sus datos de trabajo se conservarán.')).toBeInTheDocument();
    expect(screen.queryByText(/teamWorkspace\./)).not.toBeInTheDocument();

    const confirmButtons = screen.getAllByRole('button', { name: 'Revocar acceso' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => expect(screen.getByText('Acceso revocado correctamente.')).toBeInTheDocument());
    expect(screen.queryByRole('heading', { name: 'Revocar acceso' })).not.toBeInTheDocument();
  });

  it('keeps the revoke dialog open and shows the error inline when the server call fails', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedRemoveRemoteMember.mockRejectedValue(new Error('The organization must keep at least one ADMIN'));
    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('revoke-access-usr-admin'));
    const confirmButtons = screen.getAllByRole('button', { name: 'Revocar acceso' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => expect(screen.getByText('The organization must keep at least one ADMIN')).toBeInTheDocument());
    // Dialog is still open — the failed action must not be silently swallowed.
    expect(screen.getByRole('heading', { name: 'Revocar acceso' })).toBeInTheDocument();
  });

  it('"Conceder acceso" on an existing person opens a dedicated modal — never the "Añadir nueva persona" wizard', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedListRemoteAccessDirectory.mockResolvedValue({ people: [], invitations: [] });
    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('grant-access-emp-emp-dave'));

    expect(screen.getByRole('heading', { name: 'Conceder acceso a Dave Worker' })).toBeInTheDocument();
    expect(screen.queryByText('Añadir nueva persona')).not.toBeInTheDocument();
    expect(screen.queryByText('Confirmar y crear persona')).not.toBeInTheDocument();
    // Only the fields this flow actually needs — no identity/employment steps.
    expect(screen.getByTestId('grant-access-email-input')).toBeInTheDocument();
    expect(screen.getByTestId('grant-access-role-select')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Nombre completo/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/teamWorkspace\./)).not.toBeInTheDocument();
  });

  it('grants access again with a review step, sending only the existing employeeId (no new person/employee)', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedListRemoteAccessDirectory.mockResolvedValue({ people: [], invitations: [] });
    mockedCreateRemoteAccessInvitation.mockResolvedValue({
      invitation: {
        id: 'inv-1', organizationId: 'org-1', organizationPersonId: 'person-1', email: 'dave@example.com',
        status: 'PENDING', createdAt: '2026-01-01', expiresAt: '2026-01-08', acceptedAt: null, revokedAt: null,
        lastSentAt: '2026-01-01', lastDeliveryAt: '2026-01-01', deliveryStatus: 'SENT', sendAttempts: 1,
      },
      delivery: { status: 'SENT' },
    });
    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('grant-access-emp-emp-dave'));
    fireEvent.change(screen.getByTestId('grant-access-email-input'), { target: { value: 'dave@example.com' } });
    fireEvent.click(screen.getByTestId('grant-access-next'));

    expect(screen.getByRole('heading', { name: 'Revisar acceso' })).toBeInTheDocument();
    const review = within(screen.getByTestId('grant-access-review'));
    expect(review.getByText('Dave Worker')).toBeInTheDocument();
    expect(review.getByText('dave@example.com')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('grant-access-submit'));

    await waitFor(() => expect(mockedCreateRemoteAccessInvitation).toHaveBeenCalledWith({
      email: 'dave@example.com',
      displayName: 'Dave Worker',
      role: 'EMPLOYEE',
      employeeId: 'emp-dave',
      locale: 'es',
    }));
    await waitFor(() => expect(screen.getByText('Invitación enviada correctamente.')).toBeInTheDocument());
    expect(mockedListRemoteMembers).toHaveBeenCalledTimes(2);
  });

  it('rejects an invalid email before submitting, and keeps the form open with a translated server error otherwise', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedListRemoteAccessDirectory.mockResolvedValue({ people: [], invitations: [] });
    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('grant-access-emp-emp-dave'));
    fireEvent.change(screen.getByTestId('grant-access-email-input'), { target: { value: 'not-an-email' } });
    fireEvent.click(screen.getByTestId('grant-access-next'));
    expect(screen.getByText('Introduce un email válido.')).toBeInTheDocument();
    expect(mockedCreateRemoteAccessInvitation).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('grant-access-email-input'), { target: { value: 'dave@example.com' } });
    const { ApiError } = await import('../../lib/session');
    mockedCreateRemoteAccessInvitation.mockRejectedValue(new ApiError(409, 'already linked', 'EMPLOYEE_ALREADY_LINKED'));
    fireEvent.click(screen.getByTestId('grant-access-next'));
    fireEvent.click(screen.getByTestId('grant-access-submit'));

    await waitFor(() => expect(screen.getByText('Esta ficha de empleado ya está vinculada a otra cuenta activa.')).toBeInTheDocument());
    // The form stays open with the entered data preserved, ready to retry.
    expect(screen.getByRole('heading', { name: 'Revisar acceso' })).toBeInTheDocument();
    expect(within(screen.getByTestId('grant-access-review')).getByText('dave@example.com')).toBeInTheDocument();
  });
});


describe('EquipoModal — Tab 2: ROLES Y ACCESO & Ownership Transfer', () => {
  it('displays members authority, roles, and scopes', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    renderModal('OWNER');

    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('tab-roles'));

    expect(screen.getByTestId('role-row-usr-owner')).toHaveTextContent('Propietario');
    expect(screen.getByTestId('role-row-usr-admin')).toHaveTextContent('Administrador');
    expect(screen.getByTestId('role-row-usr-planner')).toHaveTextContent('Planificador');
    expect(screen.getByTestId('role-row-usr-planner')).toHaveTextContent('Áreas (1)');
  });

  it('shows Transferir propiedad button ONLY for active OWNER', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);

    // Render as OWNER
    const { unmount } = render(
      <I18nProvider>
        <EquipoModal
          isOpen
          onClose={() => {}}
          employees={employeesFixture}
          areas={areasFixture}
          currentUserId="usr-owner"
          currentUserRole="OWNER"
          onChanged={() => {}}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('tab-roles'));
    expect(screen.getByTestId('transfer-ownership-button')).toBeInTheDocument();
    unmount();

    // Render as ADMIN
    render(
      <I18nProvider>
        <EquipoModal
          isOpen
          onClose={() => {}}
          employees={employeesFixture}
          areas={areasFixture}
          currentUserId="usr-admin"
          currentUserRole="ADMIN"
          onChanged={() => {}}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('tab-roles'));
    expect(screen.queryByTestId('transfer-ownership-button')).not.toBeInTheDocument();
  });

  it('executes ownership transfer with confirmation and former owner role selection', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedTransferRemoteOwnership.mockResolvedValue({
      transferred: true,
      previousOwnerUserId: 'usr-owner',
      newOwnerUserId: 'usr-admin',
      previousOwnerRole: 'ADMIN',
    });

    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('tab-roles'));

    // Open transfer dialog
    fireEvent.click(screen.getByTestId('transfer-ownership-button'));
    expect(screen.getByTestId('transfer-ownership-dialog')).toBeInTheDocument();

    // Select new owner
    fireEvent.change(screen.getByTestId('new-owner-select'), { target: { value: 'usr-admin' } });

    // Select former owner role
    fireEvent.change(screen.getByTestId('previous-owner-role-select'), { target: { value: 'ADMIN' } });

    // Check confirmation checkbox
    fireEvent.click(screen.getByTestId('transfer-confirm-checkbox'));

    // Submit transfer
    fireEvent.click(screen.getByTestId('confirm-transfer-ownership-button'));

    await waitFor(() => {
      expect(mockedTransferRemoteOwnership).toHaveBeenCalledWith('usr-admin', 'ADMIN');
    });
  });

  it('allows changing role of non-owner member', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedUpdateRemoteMemberRole.mockResolvedValue(undefined);

    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('tab-roles'));

    // Click "Cambiar rol" for Bob Admin
    fireEvent.click(screen.getByTestId('change-role-usr-admin'));
    expect(screen.getByTestId('change-role-modal')).toBeInTheDocument();

    // Verify OWNER is NOT in the dropdown
    const roleSelect = screen.getByTestId('select-new-role');
    expect(roleSelect).not.toHaveTextContent('Propietario');
    expect(roleSelect).not.toHaveTextContent('OWNER');

    // Change to PLANNER
    fireEvent.change(roleSelect, { target: { value: 'PLANNER' } });
    fireEvent.click(screen.getByTestId('save-role-change-button'));

    await waitFor(() => {
      expect(mockedUpdateRemoteMemberRole).toHaveBeenCalledWith(
        'usr-admin',
        'PLANNER',
        null,
        expect.objectContaining({ plannerScopeType: 'ORGANIZATION' }),
      );
    });
  });
});

describe('EquipoModal — Tab 2: PLANNER Scopes', () => {
  it('allows managing planner scope with specific areas', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedUpdateRemoteMemberRole.mockResolvedValue(undefined);

    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('tab-roles'));

    // Click "Gestionar ámbito" for Charlie Planner
    fireEvent.click(screen.getByTestId('manage-scope-usr-planner'));
    expect(screen.getByTestId('change-role-modal')).toBeInTheDocument();

    // Select specific areas radio
    const areasRadio = screen.getByTestId('scope-radio-areas');
    fireEvent.click(areasRadio);

    // Toggle area-sec checkbox
    const secCheckbox = screen.getByTestId('scope-area-area-sec');
    fireEvent.click(secCheckbox);

    fireEvent.click(screen.getByTestId('save-role-change-button'));

    await waitFor(() => {
      expect(mockedUpdateRemoteMemberRole).toHaveBeenCalledWith(
        'usr-planner',
        'PLANNER',
        'area-ops',
        expect.objectContaining({
          plannerScopeType: 'AREAS',
          scopedAreaIds: expect.arrayContaining(['area-ops', 'area-sec']),
        }),
      );
    });
  });

  it('allows managing planner scope with specific employees and search', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedUpdateRemoteMemberRole.mockResolvedValue(undefined);

    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('tab-roles'));

    // Click "Gestionar ámbito" for Charlie Planner
    fireEvent.click(screen.getByTestId('manage-scope-usr-planner'));

    // Select specific employees radio
    const employeesRadio = screen.getByTestId('scope-radio-employees');
    fireEvent.click(employeesRadio);

    // Verify search and counter exist
    expect(screen.getByTestId('scope-employee-search')).toBeInTheDocument();
    expect(screen.getByTestId('scope-selected-employees-count')).toHaveTextContent('0 seleccionados');

    // Select employee
    const empCheckbox = screen.getByTestId('scope-employee-emp-bob');
    fireEvent.click(empCheckbox);

    expect(screen.getByTestId('scope-selected-employees-count')).toHaveTextContent('1 seleccionados');

    fireEvent.click(screen.getByTestId('save-role-change-button'));

    await waitFor(() => {
      expect(mockedUpdateRemoteMemberRole).toHaveBeenCalledWith(
        'usr-planner',
        'PLANNER',
        null,
        expect.objectContaining({
          plannerScopeType: 'EMPLOYEES',
          scopedEmployeeIds: ['emp-bob'],
        }),
      );
    });
  });
});

describe('EquipoModal — Tab 3: ÁREAS', () => {
  it('displays empty state when organization has 0 areas and allows creating first area', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    // The modal refreshes areas on open (real usage: a stale/in-flight
    // App-level area fetch must never leak into this feature) — override the
    // suite's default non-empty fixture to actually simulate zero areas.
    mockedListRemoteAreas.mockResolvedValue([]);
    mockedCreateRemoteArea.mockResolvedValue({
      id: 'area-new',
      name: 'Mantenimiento',
      code: 'MNT',
      active: true,
      createdAt: '2026-09-07',
    });

    renderModal('OWNER', 'usr-owner', []);
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('tab-areas'));
    expect(screen.getByTestId('empty-areas-state')).toBeInTheDocument();

    // Click "+ Crear primera área"
    fireEvent.click(screen.getByTestId('create-first-area-button'));
    expect(screen.getByTestId('area-modal')).toBeInTheDocument();

    // Fill form
    fireEvent.change(screen.getByTestId('area-name-input'), { target: { value: 'Mantenimiento' } });
    fireEvent.change(screen.getByTestId('area-code-input'), { target: { value: 'mnt' } });

    // Submit
    fireEvent.click(screen.getByTestId('save-area-button'));

    await waitFor(() => {
      expect(mockedCreateRemoteArea).toHaveBeenCalledWith({
        name: 'Mantenimiento',
        code: 'MNT',
      });
    });
  });

  it('refreshes areas on open instead of trusting a stale/empty parent prop', async () => {
    // Reproduces a real Production bug: App-level hydration sets `areas`
    // asynchronously, after the dashboard (and this modal's own trigger)
    // is already clickable — opening Team Management (and, from there, the
    // CSV importers) in that window used to carry a stale, empty area list
    // into every area-dependent feature, rejecting every valid area
    // reference as "unknown". The modal must fetch its own fresh copy.
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedListRemoteAreas.mockResolvedValue(areasFixture);

    renderModal('OWNER', 'usr-owner', []); // stale/in-flight parent state: no areas yet
    await waitFor(() => expect(mockedListRemoteAreas).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('tab-areas'));
    await waitFor(() => expect(screen.getByTestId('areas-table')).toBeInTheDocument());
    expect(screen.getByTestId('area-row-area-ops')).toHaveTextContent('Operaciones');
  });

  it('displays areas table with active status, employee count, and planner count', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);

    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('tab-areas'));
    expect(screen.getByTestId('areas-table')).toBeInTheDocument();

    const opsRow = screen.getByTestId('area-row-area-ops');
    expect(opsRow).toHaveTextContent('Operaciones');
    expect(opsRow).toHaveTextContent('OPS');
    expect(opsRow).toHaveTextContent('Activa');
    expect(opsRow).toHaveTextContent('1 empleado');
  });

  it('allows editing an existing area', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedUpdateRemoteArea.mockResolvedValue({
      id: 'area-ops',
      name: 'Operaciones y Vuelo',
      code: 'OPS',
      active: true,
      createdAt: '2026-01-01',
    });

    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('tab-areas'));

    // Click Edit on area-ops
    fireEvent.click(screen.getByTestId('edit-area-area-ops'));
    expect(screen.getByTestId('area-modal')).toBeInTheDocument();

    const nameInput = screen.getByTestId('area-name-input');
    expect(nameInput).toHaveValue('Operaciones');

    fireEvent.change(nameInput, { target: { value: 'Operaciones y Vuelo' } });
    fireEvent.click(screen.getByTestId('save-area-button'));

    await waitFor(() => {
      expect(mockedUpdateRemoteArea).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'area-ops',
          name: 'Operaciones y Vuelo',
        }),
      );
    });
  });

  it('reactivates an inactive area with a null code: blocks close/other edits while saving and releases state on success and error', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    const inactive: RemoteArea[] = [
      { id: 'area-ops', name: 'Operaciones', code: null, active: false, createdAt: '2026-01-01' },
      { id: 'area-sec', name: 'Seguridad', code: 'SEC', active: true, createdAt: '2026-01-01' },
    ];
    mockedListRemoteAreas.mockResolvedValue(inactive);
    let resolveSave: (area: RemoteArea) => void = () => {};
    mockedUpdateRemoteArea.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));

    renderModal('OWNER', 'usr-owner', inactive);
    await waitFor(() => expect(mockedListRemoteAreas).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('tab-areas'));
    fireEvent.click(await screen.findByTestId('edit-area-area-ops'));
    expect((screen.getByTestId('area-code-input') as HTMLInputElement).value).toBe('');

    fireEvent.click(screen.getByTestId('area-active-checkbox'));
    fireEvent.click(screen.getByTestId('save-area-button'));
    expect(mockedUpdateRemoteArea).toHaveBeenCalledWith({ id: 'area-ops', name: 'Operaciones', code: null, active: true });

    // While saving: no close, no cancel, no other edit.
    expect(screen.getByTestId('save-area-button')).toHaveTextContent('Guardando');
    expect(screen.getByTestId('cancel-area-button')).toBeDisabled();
    expect(screen.getByTestId('edit-area-area-sec')).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('area-modal')).toBeInTheDocument();

    resolveSave({ id: 'area-ops', name: 'Operaciones', code: null, active: true, createdAt: '2026-01-01' });
    await waitFor(() => expect(screen.queryByTestId('area-modal')).not.toBeInTheDocument());

    // A different form never inherits the saving state.
    fireEvent.click(screen.getByTestId('edit-area-area-sec'));
    expect(screen.getByTestId('save-area-button')).toHaveTextContent('Guardar');
    expect(screen.getByTestId('save-area-button')).not.toHaveTextContent('Guardando');

    // Error path also releases the saving state and keeps the modal open.
    mockedUpdateRemoteArea.mockRejectedValueOnce(new Error('Conflicto'));
    fireEvent.click(screen.getByTestId('save-area-button'));
    await waitFor(() => expect(screen.getByTestId('area-modal')).toHaveTextContent('Conflicto'));
    expect(screen.getByTestId('save-area-button')).not.toHaveTextContent('Guardando');
    expect(screen.getByTestId('cancel-area-button')).not.toBeDisabled();
  });

  it('switches to assignments tab when clicking manage assignments on an area', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);

    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('tab-areas'));
    fireEvent.click(screen.getByTestId('manage-area-assignments-area-ops'));

    expect(screen.getByTestId('assignments-tab')).toBeInTheDocument();
  });
});

describe('EquipoModal — Tab 4: ASIGNACIONES & Bulk Operations', () => {
  it('preserves Asignaciones search focus when the modal parent rerenders during typing', async () => {
    renderModalWithParentRerenderOnInput('assignments');

    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    const searchInput = screen.getByTestId('bulk-employee-search');
    searchInput.focus();
    fireEvent.input(searchInput, { target: { value: 'a' } });
    fireEvent.input(searchInput, { target: { value: 'ab' } });
    fireEvent.input(searchInput, { target: { value: 'abc' } });

    expect(searchInput).toHaveValue('abc');
    expect(document.activeElement).toBe(searchInput);
    expect(screen.getByRole('button', { name: 'Cerrar' })).not.toHaveFocus();
  });

  it('manage area lists every member (primary or secondary) as already assigned and only lets eligible employees be selected', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    const multi: RemoteEmployee[] = [
      { id: 'emp-bob', organizationId: 'org-1', externalEmployeeId: 'B1', name: 'Bob', userId: null, areaId: 'area-ops', areaIds: ['area-ops', 'area-sec'], status: 'active' },
      { id: 'emp-dave', organizationId: 'org-1', externalEmployeeId: 'D1', name: 'Dave', userId: null, areaId: 'area-sec', areaIds: ['area-sec'], status: 'active' },
      { id: 'emp-eve', organizationId: 'org-1', externalEmployeeId: 'E1', name: 'Eve', userId: null, areaId: null, areaIds: [], status: 'active' },
    ];
    renderModal('OWNER', 'usr-owner', areasFixture, null, multi);
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('tab-areas'));
    // Counter uses membership: Bob (secondary) + Dave (primary) belong to Seguridad.
    expect(screen.getByTestId('area-row-area-sec')).toHaveTextContent('2 empleados');
    fireEvent.click(screen.getByTestId('manage-area-assignments-area-sec'));

    // Both members are listed, flagged as already assigned and not selectable.
    expect(screen.getByTestId('bulk-already-in-target-emp-bob')).toBeInTheDocument();
    expect(screen.getByTestId('bulk-already-in-target-emp-dave')).toBeInTheDocument();
    expect(screen.getByTestId('select-emp-emp-bob')).toBeDisabled();
    expect(screen.getByTestId('select-emp-emp-dave')).toBeDisabled();
    expect(screen.getByTestId('select-emp-emp-eve')).toBeEnabled();
    expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('0 de 1 seleccionados');

    // A selection never survives a destination or effective-date change.
    fireEvent.click(screen.getByTestId('select-emp-emp-eve'));
    expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('1 de 1 seleccionados');
    // Never today's date: the input defaults to today, and setting the same value fires no change (failed on 2026-12-01).
    fireEvent.change(screen.getByTestId('bulk-effective-date-input'), { target: { value: '2099-12-01' } });
    expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('0 de 1 seleccionados');
    fireEvent.click(screen.getByTestId('select-emp-emp-eve'));
    fireEvent.change(screen.getByTestId('bulk-target-area-select'), { target: { value: 'area-ops' } });
    expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('0 de 2 seleccionados');
    expect(screen.getByTestId('apply-bulk-move-button')).toBeDisabled();

    // Filtering away a selected employee drops it (never "1 de 0").
    fireEvent.click(screen.getByTestId('select-emp-emp-eve'));
    fireEvent.change(screen.getByTestId('bulk-filter-current-area'), { target: { value: 'area-sec' } });
    expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('0 de 1 seleccionados');
    expect(screen.getByTestId('apply-bulk-move-button')).toBeDisabled();
  });

  it('allows bulk moving employees to an area with effective date', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedBulkMoveRemoteEmployeesArea.mockResolvedValue({
      moved: true,
      count: 1,
      targetAreaId: 'area-sec',
      effectiveDate: '2026-10-01',
    });

    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    // Switch to Assignments tab
    fireEvent.click(screen.getByTestId('tab-assignments'));
    expect(screen.getByTestId('assignments-tab')).toBeInTheDocument();

    // Verify subtab is employees_to_area by default
    expect(screen.getByTestId('subtab-employees-to-area')).toHaveClass('is-active');

    // Select target area
    fireEvent.change(screen.getByTestId('bulk-target-area-select'), { target: { value: 'area-sec' } });

    // Set effective date
    fireEvent.change(screen.getByTestId('bulk-effective-date-input'), { target: { value: '2026-10-01' } });

    // Select employee emp-bob
    const checkbox = screen.getByTestId('select-emp-emp-bob');
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();

    // Verify counter (emp-dave already belongs to area-sec and is not offered)
    expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('1 de 1 seleccionados');

    // Click Apply button
    const applyButton = screen.getByTestId('apply-bulk-move-button');
    expect(applyButton).toBeEnabled();
    fireEvent.click(applyButton);

    await waitFor(() => {
      expect(mockedBulkMoveRemoteEmployeesArea).toHaveBeenCalledWith({
        employeeIds: ['emp-bob'],
        targetAreaId: 'area-sec',
        effectiveDate: '2026-10-01',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('bulk-success-message')).toHaveTextContent(
        '1 empleados asignados a "Seguridad" con fecha de efecto 2026-10-01.',
      );
    });
  });

  it('allows updating planner scope from tab 4', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedUpdateRemoteMemberRole.mockResolvedValue(undefined);

    renderModal('OWNER');
    await waitFor(() => expect(mockedListRemoteMembers).toHaveBeenCalled());

    // Switch to Assignments tab
    fireEvent.click(screen.getByTestId('tab-assignments'));

    // Switch to Planner scopes subtab
    fireEvent.click(screen.getByTestId('subtab-planner-scopes'));
    expect(screen.getByTestId('subtab-planner-scopes')).toHaveClass('is-active');

    // Select planner
    fireEvent.change(screen.getByTestId('tab4-planner-select'), { target: { value: 'usr-planner' } });

    // Switch scope mode to ORGANIZATION
    fireEvent.click(screen.getByTestId('tab4-scope-org'));

    // Click save
    fireEvent.click(screen.getByTestId('save-tab4-planner-scope-button'));

    await waitFor(() => {
      expect(mockedUpdateRemoteMemberRole).toHaveBeenCalledWith(
        'usr-planner',
        'PLANNER',
        null,
        {
          plannerScopeType: 'ORGANIZATION',
          scopedAreaIds: [],
          scopedEmployeeIds: [],
        },
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId('tab4-planner-success')).toHaveTextContent(
        'Ámbito de planificación guardado correctamente.',
      );
    });
  });
});

describe('EquipoModal — initialEmployeeId & Import Recovery', () => {
  it('focuses the target employee and automatically opens the edit employee sheet', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    renderModal('ADMIN', 'usr-admin', areasFixture, 'emp-dave');

    // Tab should be personas
    expect(screen.getByTestId('tab-personas')).toHaveClass('is-active');

    // Wait for members and employees to render
    await waitFor(() => {
      expect(screen.getByTestId('persona-row-emp-emp-dave')).toBeInTheDocument();
    });

    // Target employee row should have data-focused="true" and recovery badge
    const targetRow = screen.getByTestId('persona-row-emp-emp-dave');
    expect(targetRow).toHaveAttribute('data-focused', 'true');
    expect(screen.getByTestId('target-recovery-badge')).toBeInTheDocument();

    // The edit modal should open automatically
    expect(screen.getByTestId('edit-employee-modal')).toBeInTheDocument();
    expect(screen.getByLabelText(/nombre y apellidos/i)).toHaveValue('Dave Worker');
    expect(screen.getByLabelText(/identificador externo/i)).toHaveValue('EMP-002');
  });

  it('allows saving updated employee data from edit sheet and triggers onChanged', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    mockedUpdateRemoteEmployee.mockResolvedValue({
      id: 'emp-dave',
      organizationId: 'org-1',
      name: 'Dave Worker Completo',
      userId: null,
      externalEmployeeId: 'EMP-002-FIXED',
      areaId: 'area-ops',
      status: 'active',
    });

    const { onChanged } = renderModal('ADMIN', 'usr-admin', areasFixture, 'emp-dave');

    await waitFor(() => {
      expect(screen.getByTestId('edit-employee-modal')).toBeInTheDocument();
    });

    // Update name
    fireEvent.change(screen.getByLabelText(/nombre y apellidos/i), {
      target: { value: 'Dave Worker Completo' },
    });
    // Update external ID
    fireEvent.change(screen.getByLabelText(/identificador externo/i), {
      target: { value: 'EMP-002-FIXED' },
    });
    // Update areas (multi-area: ensure both Operaciones and Seguridad are checked, Operaciones as primary)
    const opsCheckbox = screen.getByTestId('edit-employee-area-checkbox-area-ops') as HTMLInputElement;
    const secCheckbox = screen.getByTestId('edit-employee-area-checkbox-area-sec') as HTMLInputElement;
    if (!opsCheckbox.checked) fireEvent.click(opsCheckbox);
    if (!secCheckbox.checked) fireEvent.click(secCheckbox);
    fireEvent.click(screen.getByTestId('edit-employee-primary-area-area-ops'));
    // Update status
    fireEvent.change(screen.getByLabelText(/estado operativo/i), {
      target: { value: 'active' },
    });

    // Save
    fireEvent.click(screen.getByTestId('save-employee-button'));

    await waitFor(() => {
      expect(mockedUpdateRemoteEmployee).toHaveBeenCalledWith({
        id: 'emp-dave',
        name: 'Dave Worker Completo',
        externalEmployeeId: 'EMP-002-FIXED',
        areaIds: expect.arrayContaining(['area-ops', 'area-sec']),
        primaryAreaId: 'area-ops',
        status: 'active',
      });
    });

    await waitFor(() => {
      expect(onChanged).toHaveBeenCalledTimes(1);
    });

    // The edit sheet should now be closed
    await waitFor(() => {
      expect(screen.queryByTestId('edit-employee-modal')).not.toBeInTheDocument();
    });
  });
});

describe('EquipoModal — bulk provisioning is deferred', () => {
  it('does not expose CSV user provisioning or temporary credentials', async () => {
    mockedListRemoteMembers.mockResolvedValue(membersFixture);
    renderModal('ADMIN');
    await waitFor(() => expect(screen.getByTestId('equipo-modal')).toBeInTheDocument());
    expect(screen.queryByTestId('bulk-import-button')).not.toBeInTheDocument();
    expect(screen.queryByText(/credenciales temporales/i)).not.toBeInTheDocument();
  });
});
