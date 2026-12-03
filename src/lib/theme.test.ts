// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { setupLocalStorageMock } from '../test-utils/local-storage';
import { DEFAULT_THEME_MODE, loadThemeMode, resolveThemeMode, saveThemeMode, THEME_COLORS } from './theme';
import { ThemeProvider } from './theme-react';
import { useTheme } from './use-theme';

setupLocalStorageMock();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  document.head.querySelectorAll('meta[name="theme-color"]').forEach((el) => el.remove());
  delete document.documentElement.dataset.theme;
});

function ThemeProbe() {
  const { resolvedTheme, setThemeMode } = useTheme();
  return createElement(
    'div',
    null,
    createElement('span', { 'data-testid': 'resolved-theme' }, resolvedTheme),
    createElement('button', { type: 'button', onClick: () => setThemeMode('light') }, 'Light'),
    createElement('button', { type: 'button', onClick: () => setThemeMode('dark') }, 'Dark'),
  );
}

describe('theme', () => {
  it('defaults to dark when nothing is persisted', () => {
    expect(DEFAULT_THEME_MODE).toBe('dark');
    expect(loadThemeMode()).toBe('dark');
  });

  it('persists and restores the chosen theme mode', () => {
    saveThemeMode('light');
    expect(loadThemeMode()).toBe('light');
    saveThemeMode('system');
    expect(loadThemeMode()).toBe('system');
  });

  it('ignores an invalid persisted value and falls back to the default', () => {
    localStorage.setItem('anclora_theme_mode', 'blue');
    expect(loadThemeMode()).toBe('dark');
  });

  it('resolves system mode against the OS preference', () => {
    expect(resolveThemeMode('system', true)).toBe('dark');
    expect(resolveThemeMode('system', false)).toBe('light');
  });

  it('resolves an explicit mode regardless of OS preference', () => {
    expect(resolveThemeMode('light', true)).toBe('light');
    expect(resolveThemeMode('dark', false)).toBe('dark');
  });

  it('syncs meta[name="theme-color"] with the resolved theme', () => {
    render(
      createElement(ThemeProvider, null, createElement(ThemeProbe)),
    );

    const meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    expect(meta?.getAttribute('content')).toBe(THEME_COLORS.dark);
    expect(document.documentElement.dataset.theme).toBe('dark');

    fireEvent.click(screen.getByRole('button', { name: 'Light' }));
    expect(meta?.getAttribute('content')).toBe(THEME_COLORS.light);
    expect(document.documentElement.dataset.theme).toBe('light');

    fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
    expect(meta?.getAttribute('content')).toBe(THEME_COLORS.dark);
    expect(document.documentElement.dataset.theme).toBe('dark');
  });
});
