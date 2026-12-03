// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { I18nProvider } from '../../lib/i18n-react';
import { ThemeProvider } from '../../lib/theme-react';
import { setupLocalStorageMock } from '../../test-utils/local-storage';
import { ThemeToggle } from './ThemeToggle';

setupLocalStorageMock();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  document.head.querySelectorAll('meta[name="theme-color"]').forEach((el) => el.remove());
  delete document.documentElement.dataset.theme;
});

describe('ThemeToggle', () => {
  it('renders an accessible vector SVG icon and cycles dark -> system -> light', () => {
    render(
      <ThemeProvider>
        <I18nProvider>
          <ThemeToggle />
        </I18nProvider>
      </ThemeProvider>,
    );

    const button = screen.getByRole('button', { name: /Cambiar tema/i });
    expect(button).toHaveAttribute('data-theme-mode', 'dark');
    expect(button.querySelector('svg')).not.toBeNull();

    fireEvent.click(button);
    expect(button).toHaveAttribute('data-theme-mode', 'system');
    expect(button.querySelector('svg')).not.toBeNull();

    fireEvent.click(button);
    expect(button).toHaveAttribute('data-theme-mode', 'light');
    expect(button.querySelector('svg')).not.toBeNull();
  });
});
