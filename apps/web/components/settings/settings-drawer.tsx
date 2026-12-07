'use client';

import { useState } from 'react';
import {
  Moon,
  Sun,
  Monitor,
  Bell,
  BellOff,
  Vibrate,
  Type,
  RotateCcw,
  Trash2,
  Bug,
  ExternalLink,
  ChevronRight,
  Wrench,
  Info,
  Server,
} from 'lucide-react';
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { validateWsUrl } from '@claude-code-mobile/shared';
import {
  useSettings,
  isTheme,
  isFontSize,
  type Theme,
  type FontSize,
  getEffectiveTheme,
} from '@/hooks/use-settings';

interface SettingsDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

// Theme icons mapping
const themeIcons: Record<Theme, React.ReactNode> = {
  light: <Sun className="h-4 w-4" />,
  dark: <Moon className="h-4 w-4" />,
  system: <Monitor className="h-4 w-4" />,
};

const THEME_OPTIONS: readonly Theme[] = ['light', 'dark', 'system'];
const FONT_SIZE_OPTIONS: readonly FontSize[] = ['small', 'medium', 'large'];

// Theme labels
const themeLabels: Record<Theme, string> = {
  light: 'Light',
  dark: 'Dark',
  system: 'System',
};

// Font size labels
const fontSizeLabels: Record<FontSize, string> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
};

// Setting row component
function SettingRow({
  icon,
  label,
  description,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between py-3">
      <div className="flex items-center gap-3 flex-1 min-w-0">
        <div className="text-muted-foreground shrink-0">{icon}</div>
        <div className="min-w-0">
          <Label className="text-sm font-medium">{label}</Label>
          {description && (
            <p className="text-xs text-muted-foreground mt-0.5">{description}</p>
          )}
        </div>
      </div>
      <div className="shrink-0 ml-4">{children}</div>
    </div>
  );
}

// Section header component
function SectionHeader({ title }: { title: string }) {
  return (
    <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mt-6 mb-2">
      {title}
    </h3>
  );
}

export function SettingsDrawer({ open, onOpenChange }: SettingsDrawerProps) {
  const { settings, updateSetting, resetSettings, clearAllData, isLoaded } = useSettings();
  const [showResetDialog, setShowResetDialog] = useState(false);
  const [showClearDialog, setShowClearDialog] = useState(false);

  if (!isLoaded) {
    return null;
  }

  const effectiveTheme = getEffectiveTheme(settings.theme);

  return (
    <>
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent className="max-h-[90vh]">
          <DrawerHeader className="border-b">
            <DrawerTitle>Settings</DrawerTitle>
          </DrawerHeader>

          <div className="px-4 pb-8 overflow-y-auto">
            {/* Appearance Section */}
            <SectionHeader title="Appearance" />

            <SettingRow
              icon={themeIcons[settings.theme]}
              label="Theme"
              description={
                settings.theme === 'system'
                  ? `Using ${effectiveTheme} mode`
                  : undefined
              }
            >
              <Select
                value={settings.theme}
                onValueChange={(value) => {
                  if (isTheme(value)) {
                    updateSetting('theme', value);
                  }
                }}
              >
                <SelectTrigger className="w-[120px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {THEME_OPTIONS.map((theme) => (
                    <SelectItem key={theme} value={theme}>
                      <div className="flex items-center gap-2">
                        {themeIcons[theme]}
                        <span>{themeLabels[theme]}</span>
                      </div>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>

            <SettingRow
              icon={<Type className="h-4 w-4" />}
              label="Font Size"
              description="Message text size"
            >
              <Select
                value={settings.fontSize}
                onValueChange={(value) => {
                  if (isFontSize(value)) {
                    updateSetting('fontSize', value);
                  }
                }}
              >
                <SelectTrigger className="w-[120px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FONT_SIZE_OPTIONS.map((size) => (
                    <SelectItem key={size} value={size}>
                      {fontSizeLabels[size]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>

            <Separator className="my-2" />

            {/* Behavior Section */}
            <SectionHeader title="Behavior" />

            <SettingRow
              icon={<RotateCcw className="h-4 w-4" />}
              label="Auto-Resume Session"
              description="Restore last session on app open"
            >
              <Switch
                checked={settings.autoResumeSession}
                onCheckedChange={(checked) => updateSetting('autoResumeSession', checked)}
              />
            </SettingRow>

            <SettingRow
              icon={<Vibrate className="h-4 w-4" />}
              label="Haptic Feedback"
              description="Vibration on interactions"
            >
              <Switch
                checked={settings.hapticFeedback}
                onCheckedChange={(checked) => updateSetting('hapticFeedback', checked)}
              />
            </SettingRow>

            <SettingRow
              icon={<Wrench className="h-4 w-4" />}
              label="Show Tool Details"
              description="Expand tool calls by default"
            >
              <Switch
                checked={settings.showToolDetails}
                onCheckedChange={(checked) => updateSetting('showToolDetails', checked)}
              />
            </SettingRow>

            <Separator className="my-2" />

            {/* Notifications Section */}
            <SectionHeader title="Notifications" />

            <SettingRow
              icon={
                settings.pushNotificationsEnabled ? (
                  <Bell className="h-4 w-4" />
                ) : (
                  <BellOff className="h-4 w-4" />
                )
              }
              label="Push Notifications"
              description="Get notified when tasks complete"
            >
              <Switch
                checked={settings.pushNotificationsEnabled}
                onCheckedChange={(checked) => {
                  updateSetting('pushNotificationsEnabled', checked);
                  if (checked && 'Notification' in window) {
                    Notification.requestPermission();
                  }
                }}
              />
            </SettingRow>

            {settings.pushNotificationsEnabled && (
              <SettingRow
                icon={<Bell className="h-4 w-4" />}
                label="Notification Sound"
                description="Play sound with notifications"
              >
                <Switch
                  checked={settings.notificationSound}
                  onCheckedChange={(checked) => updateSetting('notificationSound', checked)}
                />
              </SettingRow>
            )}

            <Separator className="my-2" />

            {/* Advanced Section */}
            <SectionHeader title="Advanced" />

            <SettingRow
              icon={<Bug className="h-4 w-4" />}
              label="Debug Mode"
              description="Show detailed logs in console"
            >
              <Switch
                checked={settings.debugMode}
                onCheckedChange={(checked) => updateSetting('debugMode', checked)}
              />
            </SettingRow>

            <SettingRow
              icon={<Server className="h-4 w-4" />}
              label="WebSocket URL"
              description={settings.wsUrlOverride || 'Using default'}
            >
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                onClick={() => {
                  const newUrl = prompt(
                    'Enter custom WebSocket URL (ws:// or wss://, leave empty for default):',
                    settings.wsUrlOverride || ''
                  );
                  if (newUrl !== null) {
                    const trimmed = newUrl.trim();
                    if (!trimmed) {
                      updateSetting('wsUrlOverride', null);
                    } else {
                      const validated = validateWsUrl(trimmed);
                      if (validated.ok) {
                        updateSetting('wsUrlOverride', validated.value.toString());
                      } else {
                        alert(validated.error);
                      }
                    }
                  }
                }}
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
            </SettingRow>

            <Separator className="my-2" />

            {/* Data Management Section */}
            <SectionHeader title="Data" />

            <div className="space-y-2 py-2">
              <Button
                variant="outline"
                className="w-full justify-start gap-2"
                onClick={() => setShowResetDialog(true)}
              >
                <RotateCcw className="h-4 w-4" />
                Reset Settings
              </Button>

              <Button
                variant="outline"
                className="w-full justify-start gap-2 text-destructive hover:text-destructive"
                onClick={() => setShowClearDialog(true)}
              >
                <Trash2 className="h-4 w-4" />
                Clear All Data
              </Button>
            </div>

            <Separator className="my-2" />

            {/* About Section */}
            <SectionHeader title="About" />

            <div className="py-3">
              <div className="flex items-center gap-3">
                <div className="h-10 w-10 rounded-lg bg-primary/10 flex items-center justify-center">
                  <Info className="h-5 w-5 text-primary" />
                </div>
                <div>
                  <p className="font-medium">Claude Code Mobile</p>
                  <p className="text-xs text-muted-foreground">Version 1.0.0</p>
                </div>
              </div>
              <p className="text-xs text-muted-foreground mt-3">
                A mobile-friendly PWA for managing Claude Code sessions on your
                self-hosted server.
              </p>
              <Button
                variant="link"
                className="p-0 h-auto text-xs mt-2"
                onClick={() => window.open('https://github.com', '_blank', 'noopener,noreferrer')}
              >
                View on GitHub
                <ExternalLink className="h-3 w-3 ml-1" />
              </Button>
            </div>
          </div>
        </DrawerContent>
      </Drawer>

      {/* Reset Settings Confirmation Dialog */}
      <Dialog open={showResetDialog} onOpenChange={setShowResetDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reset Settings?</DialogTitle>
            <DialogDescription>
              This will reset all settings to their default values. Your sessions
              and authentication will not be affected.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowResetDialog(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                resetSettings();
                setShowResetDialog(false);
              }}
            >
              Reset
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Clear All Data Confirmation Dialog */}
      <Dialog open={showClearDialog} onOpenChange={setShowClearDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Clear All Data?</DialogTitle>
            <DialogDescription>
              This will clear all app data including your API key, session history,
              and settings. You will need to log in again.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowClearDialog(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                clearAllData();
                setShowClearDialog(false);
                onOpenChange(false);
                // Reload the page to reset state
                window.location.reload();
              }}
            >
              Clear All Data
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
