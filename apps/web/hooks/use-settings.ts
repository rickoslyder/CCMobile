'use client';

import { useState, useEffect, useCallback, useRef } from 'react';

// Settings storage key
const SETTINGS_KEY = 'ccm-settings';

// Theme types
export type Theme = 'light' | 'dark' | 'system';
export type FontSize = 'small' | 'medium' | 'large';

// Settings interface
export interface Settings {
  // Appearance
  theme: Theme;
  fontSize: FontSize;

  // Behavior
  autoResumeSession: boolean;
  hapticFeedback: boolean;
  showToolDetails: boolean;

  // Notifications
  pushNotificationsEnabled: boolean;
  notificationSound: boolean;

  // Advanced
  debugMode: boolean;
  wsUrlOverride: string | null;
}

// Default settings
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

// Font size CSS classes
export const fontSizeClasses: Record<FontSize, string> = {
  small: 'text-sm',
  medium: 'text-base',
  large: 'text-lg',
};

/**
 * Get the effective theme based on settings and system preference
 */
export function getEffectiveTheme(theme: Theme): 'light' | 'dark' {
  if (theme === 'system') {
    if (typeof window === 'undefined') return 'dark';
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return theme;
}

/**
 * Apply theme to document
 */
function applyTheme(theme: Theme): void {
  if (typeof window === 'undefined') return;

  const effectiveTheme = getEffectiveTheme(theme);
  const root = document.documentElement;

  if (effectiveTheme === 'dark') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }

  // Update meta theme-color for mobile browsers
  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) {
    metaThemeColor.setAttribute('content', effectiveTheme === 'dark' ? '#0a0a0a' : '#ffffff');
  }
}

/**
 * Load settings from localStorage
 */
function loadSettings(): Settings {
  if (typeof window === 'undefined') return defaultSettings;

  try {
    const stored = localStorage.getItem(SETTINGS_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      // Merge with defaults to handle new settings added in updates
      return { ...defaultSettings, ...parsed };
    }
  } catch (e) {
    console.error('[Settings] Failed to load settings:', e);
  }

  return defaultSettings;
}

/**
 * Save settings to localStorage
 */
function saveSettings(settings: Settings): void {
  if (typeof window === 'undefined') return;

  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch (e) {
    console.error('[Settings] Failed to save settings:', e);
  }
}

/**
 * Trigger haptic feedback if enabled and supported
 */
export function triggerHaptic(type: 'light' | 'medium' | 'heavy' = 'light'): void {
  if (typeof window === 'undefined') return;

  // Check if Vibration API is available
  if ('vibrate' in navigator) {
    const durations = { light: 10, medium: 20, heavy: 30 };
    navigator.vibrate(durations[type]);
  }
}

/**
 * Hook for managing application settings
 */
export function useSettings() {
  const [settings, setSettingsState] = useState<Settings>(defaultSettings);
  const [isLoaded, setIsLoaded] = useState(false);

  // Track current theme in a ref to avoid stale closure
  const themeRef = useRef<Theme>('system');

  // Load settings on mount
  useEffect(() => {
    const loaded = loadSettings();
    setSettingsState(loaded);
    themeRef.current = loaded.theme;
    applyTheme(loaded.theme);
    setIsLoaded(true);
  }, []);

  // Listen for system theme changes (separate effect to use current state)
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => {
      // Use ref to get current theme value, avoiding stale closure
      if (themeRef.current === 'system') {
        applyTheme('system');
      }
    };

    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, []);

  // Update a single setting
  const updateSetting = useCallback(<K extends keyof Settings>(
    key: K,
    value: Settings[K]
  ) => {
    setSettingsState((prev) => {
      const newSettings = { ...prev, [key]: value };
      saveSettings(newSettings);

      // Apply theme immediately if changed
      if (key === 'theme') {
        themeRef.current = value as Theme;
        applyTheme(value as Theme);
      }

      // Trigger haptic on setting change if enabled
      if (prev.hapticFeedback && key !== 'hapticFeedback') {
        triggerHaptic('light');
      }

      return newSettings;
    });
  }, []);

  // Reset all settings to defaults
  const resetSettings = useCallback(() => {
    setSettingsState(defaultSettings);
    saveSettings(defaultSettings);
    applyTheme(defaultSettings.theme);
  }, []);

  // Clear all app data
  const clearAllData = useCallback(() => {
    if (typeof window === 'undefined') return;

    // Clear all localStorage items with our prefix
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('ccm-')) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((key) => localStorage.removeItem(key));

    // Reset settings state
    setSettingsState(defaultSettings);
    applyTheme(defaultSettings.theme);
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

/**
 * Hook for just reading settings (no state management overhead)
 * Useful for components that only need to read settings
 */
export function useSettingsValue(): Settings {
  const [settings, setSettings] = useState<Settings>(defaultSettings);

  useEffect(() => {
    setSettings(loadSettings());
  }, []);

  return settings;
}
