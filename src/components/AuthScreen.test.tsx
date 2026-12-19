// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '../lib/i18n-react';
import { ThemeProvider } from '../lib/theme-react';
import * as session from '../lib/session';
import { AuthScreen } from './AuthScreen';

vi.mock('../lib/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/session')>();
  return { ...actual, login: vi.fn(), register: vi.fn() };
});

afterEach(cleanup);

const mockedLogin = vi.mocked(session.login);

function renderAuthScreen() {
  return render(
    <ThemeProvider>
      <I18nProvider>
        <AuthScreen onAuthenticated={() => {}} onContinueAsGuest={() => {}} />
      </I18nProvider>
    </ThemeProvider>,
  );
}

describe('AuthScreen — login password visibility toggle', () => {
  it('hides the password by default, shows it on toggle and hides again on a second toggle', () => {
    renderAuthScreen();

    const passwordInput = screen.getByLabelText('Contraseña') as HTMLInputElement;
    expect(passwordInput.type).toBe('password');

    fireEvent.click(screen.getByRole('button', { name: 'Mostrar contraseña' }));
    expect(passwordInput.type).toBe('text');

    fireEvent.click(screen.getByRole('button', { name: 'Ocultar contraseña' }));
    expect(passwordInput.type).toBe('password');
  });

  it('login still submits the typed credentials unaffected by the toggle', async () => {
    mockedLogin.mockResolvedValue({ user: { id: 'u1', email: 'a@b.com', displayName: '' }, organizationId: null, role: null, employeeId: null, memberships: [] });
    renderAuthScreen();

    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'a@b.com' } });
    const passwordInput = screen.getByLabelText('Contraseña') as HTMLInputElement;
    fireEvent.change(passwordInput, { target: { value: 'p4ssword!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mostrar contraseña' }));
    expect(passwordInput.value).toBe('p4ssword!');

    fireEvent.click(screen.getByRole('button', { name: 'Iniciar sesión' }));
    expect(mockedLogin).toHaveBeenCalledWith('a@b.com', 'p4ssword!');
  });
});

describe('AuthScreen — session-conflict handoff (?email= prefill)', () => {
  afterEach(() => window.history.replaceState({}, '', '/login'));

  it('prefills the email from the query string but never the password', () => {
    window.history.replaceState({}, '', '/login?email=toni.garcia%40e2e.test');
    renderAuthScreen();

    expect(screen.getByLabelText('Correo electrónico')).toHaveValue('toni.garcia@e2e.test');
    expect(screen.getByLabelText('Contraseña')).toHaveValue('');
  });

  it('leaves the email empty when there is no hint in the query string', () => {
    window.history.replaceState({}, '', '/login');
    renderAuthScreen();

    expect(screen.getByLabelText('Correo electrónico')).toHaveValue('');
  });
});
