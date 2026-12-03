import { Monitor, Moon, Sun } from 'lucide-react';
import { useI18n } from '../../lib/use-i18n';
import { useTheme } from '../../lib/use-theme';

export const ThemeToggle = () => {
  const { t } = useI18n();
  const { themeMode, toggleThemeMode } = useTheme();
  const themeLabel = themeMode === 'light' ? t('header.themeLight') : themeMode === 'dark' ? t('header.themeDark') : t('header.themeSystem');

  return (
    <button
      type="button"
      onClick={toggleThemeMode}
      className="theme-toggle"
      data-theme-mode={themeMode}
      title={t('header.themeLabel', { mode: themeLabel })}
      aria-label={t('header.themeToggleAria', { mode: themeLabel })}
    >
      {themeMode === 'light' ? (
        <Sun size={18} strokeWidth={2.2} className="theme-toggle__icon theme-toggle__icon--light" aria-hidden="true" />
      ) : themeMode === 'dark' ? (
        <Moon size={18} strokeWidth={2.2} className="theme-toggle__icon theme-toggle__icon--dark" aria-hidden="true" />
      ) : (
        <Monitor size={18} strokeWidth={2.2} className="theme-toggle__icon theme-toggle__icon--system" aria-hidden="true" />
      )}
    </button>
  );
};
