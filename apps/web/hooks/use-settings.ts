'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { isPlainObject, validateWsUrl } from '@claude-code-mobile/shared';

const SETTINGS_KEY = 'ccm-settings';
const SETTINGS_CHANGED_EVENT = 'ccm-settings-changed';

export type Theme = 'light' | 'dark' | 'system';
export type FontSize = 'small' | 'medium' | 'large';

export function isTheme(value: unknown): value is Theme {
  return value === 'light' || value === 'dark' || value === 'system';
}

export function isFontSize(value: unknown): value is FontSize {
  return value === 'small' || value === 'medium' || value === 'large';
}

export interface Settings {
  theme: Theme;
  fontSize: FontSize;
  autoResumeSession: boolean;
  hapticFeedback: boolean;
  showToolDetails: boolean;
  pushNotificationsEnabled: boolean;
  notificationSound: boolean;
  debugMode: boolean;
  wsUrlOverride: string | null;
}

const defaultSettings: Settings = {
  theme: 'system',
  fontSize: 'medium',
  autoResumeSession: true,
  hapticFeedback: true,
  showToolDetails: true,
  pushNotificationsEnabled: false,
  notificationSound: true,
  debugMode: false,
  wsUrlOverride: null,
};

export const fontSizeClasses: Record<FontSize, string> = {
  small: 'text-sm',
  medium: 'text-base',
  large: 'text-lg',
};

export function getEffectiveTheme(theme: Theme): 'light' | 'dark' {
  if (theme === 'system') {
    if (typeof window === 'undefined') return 'dark';
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return theme;
}

function applyTheme(theme: Theme): void {
  if (typeof window === 'undefined') return;

  const effectiveTheme = getEffectiveTheme(theme);
  const root = document.documentElement;

  if (effectiveTheme === 'dark') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }

  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) {
    metaThemeColor.setAttribute('content', effectiveTheme === 'dark' ? '#0a0a0a' : '#ffffff');
  }
}

function parseStoredSettings(raw: unknown): Settings {
  if (!isPlainObject(raw)) return defaultSettings;

  let wsUrlOverride: string | null = null;
  if (typeof raw.wsUrlOverride === 'string' && raw.wsUrlOverride.trim().length > 0) {
    const validated = validateWsUrl(raw.wsUrlOverride);
    wsUrlOverride = validated.ok ? validated.value.toString() : null;
  }

  return {
    theme: isTheme(raw.theme) ? raw.theme : defaultSettings.theme,
    fontSize: isFontSize(raw.fontSize) ? raw.fontSize : defaultSettings.fontSize,
    autoResumeSession:
      typeof raw.autoResumeSession === 'boolean'
        ? raw.autoResumeSession
        : defaultSettings.autoResumeSession,
    hapticFeedback:
      typeof raw.hapticFeedback === 'boolean'
        ? raw.hapticFeedback
        : defaultSettings.hapticFeedback,
    showToolDetails:
      typeof raw.showToolDetails === 'boolean'
        ? raw.showToolDetails
        : defaultSettings.showToolDetails,
    pushNotificationsEnabled:
      typeof raw.pushNotificationsEnabled === 'boolean'
        ? raw.pushNotificationsEnabled
        : defaultSettings.pushNotificationsEnabled,
    notificationSound:
      typeof raw.notificationSound === 'boolean'
        ? raw.notificationSound
        : defaultSettings.notificationSound,
    debugMode:
      typeof raw.debugMode === 'boolean' ? raw.debugMode : defaultSettings.debugMode,
    wsUrlOverride,
  };
}

function loadSettings(): Settings {
  if (typeof window === 'undefined') return defaultSettings;

  try {
    const stored = localStorage.getItem(SETTINGS_KEY);
    if (stored) {
      const parsed: unknown = JSON.parse(stored);
      return parseStoredSettings(parsed);
    }
  } catch (e) {
    console.error('[Settings] Failed to load settings:', e);
  }

  return defaultSettings;
}

function saveSettings(settings: Settings): void {
  if (typeof window === 'undefined') return;

  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    window.dispatchEvent(new CustomEvent<Settings>(SETTINGS_CHANGED_EVENT, { detail: settings }));
  } catch (e) {
    console.error('[Settings] Failed to save settings:', e);
  }
}

export function triggerHaptic(type: 'light' | 'medium' | 'heavy' = 'light'): void {
  if (typeof window === 'undefined') return;

  if ('vibrate' in navigator) {
    const durations = { light: 10, medium: 20, heavy: 30 };
    navigator.vibrate(durations[type]);
  }
}

export function useSettings() {
  const [settings, setSettingsState] = useState<Settings>(defaultSettings);
  const [isLoaded, setIsLoaded] = useState(false);

  const themeRef = useRef<Theme>('system');

  useEffect(() => {
    const loaded = loadSettings();
    setSettingsState(loaded);
    themeRef.current = loaded.theme;
    applyTheme(loaded.theme);
    setIsLoaded(true);

    const handleSettingsChanged = (event: Event) => {
      const next =
        event instanceof CustomEvent && event.detail
          ? parseStoredSettings(event.detail)
          : loadSettings();
      setSettingsState(next);
      themeRef.current = next.theme;
      applyTheme(next.theme);
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === SETTINGS_KEY || event.key === null) {
        const next = loadSettings();
        setSettingsState(next);
        themeRef.current = next.theme;
        applyTheme(next.theme);
      }
    };

    window.addEventListener(SETTINGS_CHANGED_EVENT, handleSettingsChanged);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(SETTINGS_CHANGED_EVENT, handleSettingsChanged);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => {
      if (themeRef.current === 'system') {
        applyTheme('system');
      }
    };

    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, []);

  const updateSetting = useCallback(
    <K extends keyof Settings>(key: K, value: Settings[K]) => {
      setSettingsState((prev) => {
        const newSettings: Settings = { ...prev, [key]: value };
        saveSettings(newSettings);

        if (key === 'theme' && isTheme(value)) {
          themeRef.current = value;
          applyTheme(value);
        }

        if (prev.hapticFeedback && key !== 'hapticFeedback') {
          triggerHaptic('light');
        }

        return newSettings;
      });
    },
    []
  );

  const resetSettings = useCallback(() => {
    setSettingsState(defaultSettings);
    saveSettings(defaultSettings);
    themeRef.current = defaultSettings.theme;
    applyTheme(defaultSettings.theme);
  }, []);

  const clearAllData = useCallback(() => {
    if (typeof window === 'undefined') return;

    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('ccm-')) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((key) => localStorage.removeItem(key));

    setSettingsState(defaultSettings);
    themeRef.current = defaultSettings.theme;
    applyTheme(defaultSettings.theme);
    window.dispatchEvent(new CustomEvent<Settings>(SETTINGS_CHANGED_EVENT, { detail: defaultSettings }));
  }, []);

  return {
    settings,
    isLoaded,
    updateSetting,
    resetSettings,
    clearAllData,
    triggerHaptic: settings.hapticFeedback ? triggerHaptic : () => {},
  };
}

export function useSettingsValue(): Settings {
  const [settings, setSettings] = useState<Settings>(defaultSettings);

  useEffect(() => {
    setSettings(loadSettings());
  }, []);

  return settings;
}
