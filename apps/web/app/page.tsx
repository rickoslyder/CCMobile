'use client';

import { useState, useCallback, useMemo, useEffect, useRef, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { Menu, Plus, FolderOpen, Settings, Wifi, WifiOff, Loader2, LogOut } from 'lucide-react';
import { useWebSocket, type ConnectionStatus } from '@/hooks/use-websocket';
import { useSettings } from '@/hooks/use-settings';
import { MessageList } from '@/components/chat/message-list';
import { MessageInput } from '@/components/chat/message-input';
import { LoginDialog } from '@/components/auth/login-dialog';
import { SettingsDrawer } from '@/components/settings/settings-drawer';
import { Button } from '@/components/ui/button';
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from '@/components/ui/drawer';
import { cn, formatDate, truncate } from '@/lib/utils';
import type { Session, Project, ParsedMessage, ServerMessage, ClientMessage } from '@claude-code-mobile/shared';

const TOKEN_STORAGE_KEY = 'ccm-api-token';
const LAST_SESSION_KEY = 'ccm-last-session';

function getStoredToken(): string {
  if (typeof window === 'undefined') return '';
  return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
}

function setStoredToken(token: string): void {
  if (typeof window === 'undefined') return;
  if (token) {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

// Loading fallback component
function LoadingFallback() {
  return (
    <div className="flex items-center justify-center h-screen bg-background">
      <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
    </div>
  );
}

// Main page wrapper with Suspense
export default function HomePage() {
  return (
    <Suspense fallback={<LoadingFallback />}>
      <HomePageContent />
    </Suspense>
  );
}

// Actual page content that uses useSearchParams
function HomePageContent() {
  const searchParams = useSearchParams();
  const { settings, triggerHaptic } = useSettings();

  // Auth state
  const [token, setToken] = useState<string>('');
  const [showLogin, setShowLogin] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isInitialized, setIsInitialized] = useState(false);

  // Session state
  const [sessions, setSessions] = useState<Session[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [currentSession, setCurrentSession] = useState<Session | null>(null);
  const [messages, setMessages] = useState<ParsedMessage[]>([]);
  const [streamingContent, setStreamingContent] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingSessionLoad, setPendingSessionLoad] = useState<string | null>(null);

  // Ref to hold current session for callbacks (avoids stale closure)
  const currentSessionRef = useRef<Session | null>(null);
  const streamingContentRef = useRef('');

  // Keep refs in sync with state
  useEffect(() => {
    currentSessionRef.current = currentSession;
  }, [currentSession]);

  useEffect(() => {
    streamingContentRef.current = streamingContent;
  }, [streamingContent]);

  // Ref to hold send function (avoids stale closure in handleMessage)
  const sendRef = useRef<((msg: ClientMessage) => void) | null>(null);

  // Ref to hold pending message when starting a new session
  const pendingMessageRef = useRef<string | null>(null);

  // Load stored token and check for session in URL on mount
  useEffect(() => {
    const stored = getStoredToken();
    if (stored) {
      setToken(stored);
    } else {
      setShowLogin(true);
    }

    // Check for session in URL or localStorage
    const urlSession = searchParams.get('session');
    const storedSession = localStorage.getItem(LAST_SESSION_KEY);
    if (urlSession) {
      setPendingSessionLoad(urlSession);
    } else if (storedSession) {
      setPendingSessionLoad(storedSession);
    }

    setIsInitialized(true);
  }, [searchParams]);

  // Update URL and localStorage when session changes
  useEffect(() => {
    if (currentSession) {
      // Update URL without navigation
      const url = new URL(window.location.href);
      url.searchParams.set('session', currentSession.id);
      window.history.replaceState({}, '', url.toString());
      // Save to localStorage
      localStorage.setItem(LAST_SESSION_KEY, currentSession.id);
    }
  }, [currentSession]);

  // Auto-load pending session when sessions list arrives
  useEffect(() => {
    if (pendingSessionLoad && sessions.length > 0 && !currentSession) {
      const session = sessions.find(s => s.id === pendingSessionLoad);
      if (session) {
        console.log('[App] Auto-loading session from URL/storage:', session.id);
        setCurrentSession(session);
        setMessages([]); // Clear while loading
        sendRef.current?.({ type: 'get-session-messages', sessionId: session.id });
        sendRef.current?.({ type: 'subscribe', sessionId: session.id });
        setPendingSessionLoad(null);
      } else {
        // Session not found, clear pending
        console.log('[App] Pending session not found:', pendingSessionLoad);
        setPendingSessionLoad(null);
      }
    }
  }, [pendingSessionLoad, sessions, currentSession]);

  // Handle incoming WebSocket messages
  const handleMessage = useCallback((message: ServerMessage) => {
    switch (message.type) {
      case 'connected':
        console.log('[App] Connected to server, version:', message.version);
        setAuthError(null);
        setShowLogin(false);
        // Request sessions list using ref to avoid stale closure
        console.log('[App] Requesting sessions and projects...');
        sendRef.current?.({ type: 'list-sessions' });
        sendRef.current?.({ type: 'list-projects' });
        break;

      case 'sessions-list':
        console.log('[App] Received', message.sessions.length, 'sessions');
        setSessions(message.sessions);
        break;

      case 'projects-list':
        console.log('[App] Received', message.projects.length, 'projects');
        setProjects(message.projects);
        break;

      case 'session-messages':
        console.log('[App] Received', message.messages.length, 'messages for session');
        // Convert timestamp strings back to Date objects
        setMessages(message.messages.map(m => ({
          ...m,
          timestamp: new Date(m.timestamp),
        })));
        break;

      case 'session-created': {
        const newSession = {
          id: message.sessionId,
          projectId: '',
          projectPath: message.projectPath,
          projectName: message.projectPath.split('/').pop() || 'Unknown',
          lastMessage: '',
          lastMessageTimestamp: new Date().toISOString(),
          messageCount: 0,
          status: 'running' as const,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        setCurrentSession(newSession);
        setMessages([]);

        // Send pending message if there is one
        const pendingMessage = pendingMessageRef.current;
        if (pendingMessage) {
          console.log('[App] Sending pending message to new session');
          sendRef.current?.({ type: 'input', sessionId: message.sessionId, content: pendingMessage });
          pendingMessageRef.current = null;
          setIsStreaming(true);
        }
        break;
      }

      case 'output':
        if (message.stream) {
          setStreamingContent((prev) => prev + message.content + '\n');
        } else {
          // Final message - use ref to get current streaming content
          const currentStreaming = streamingContentRef.current;
          if (currentStreaming || message.content) {
            setMessages((prev) => [
              ...prev,
              {
                id: crypto.randomUUID(),
                role: 'assistant',
                content: currentStreaming + message.content,
                timestamp: new Date(),
              },
            ]);
            setStreamingContent('');
          }
          setIsStreaming(false);
        }
        break;

      case 'session-ended':
        // Use ref to get current session and streaming content
        const currSession = currentSessionRef.current;
        const currStreaming = streamingContentRef.current;
        if (currSession?.id === message.sessionId) {
          setIsStreaming(false);
          // Finalize any streaming content
          if (currStreaming) {
            setMessages((prev) => [
              ...prev,
              {
                id: crypto.randomUUID(),
                role: 'assistant',
                content: currStreaming,
                timestamp: new Date(),
              },
            ]);
            setStreamingContent('');
          }
        }
        break;

      case 'error':
        console.error('[App] Server error:', message.message);
        if (message.code === 'AUTH_REQUIRED') {
          setAuthError('Invalid API key. Please try again.');
          setShowLogin(true);
          setStoredToken(''); // Clear invalid token
        } else {
          // Show error to user and auto-dismiss after 5 seconds
          setError(message.message);
          setTimeout(() => setError(null), 5000);
        }
        break;
    }
  }, []); // No dependencies - uses refs instead

  // Handle connection status changes
  const handleStatusChange = useCallback((newStatus: ConnectionStatus) => {
    if (newStatus === 'error' || newStatus === 'disconnected') {
      // If we had a token and got disconnected, it might be invalid
      if (token && !showLogin) {
        // Will attempt reconnect automatically
      }
    }
  }, [token, showLogin]);

  // WebSocket connection - only connect if we have a token
  const { status, send, isConnected, disconnect } = useWebSocket({
    url: process.env.NEXT_PUBLIC_WS_URL,
    token: token,
    onMessage: handleMessage,
    onStatusChange: handleStatusChange,
    // Don't auto-connect if no token
    maxReconnectAttempts: token ? 10 : 0,
  });

  // Keep sendRef in sync with send function
  useEffect(() => {
    sendRef.current = send;
  }, [send]);

  // Handle login
  const handleLogin = useCallback((newToken: string) => {
    setToken(newToken);
    setStoredToken(newToken);
    setAuthError(null);
  }, []);

  // Handle logout
  const handleLogout = useCallback(() => {
    disconnect();
    setToken('');
    setStoredToken('');
    setShowLogin(true);
    setSessions([]);
    setProjects([]);
    setCurrentSession(null);
    setMessages([]);
  }, [disconnect]);

  // Start a new session
  const startNewSession = useCallback((projectPath: string) => {
    send({ type: 'start', projectPath });
    setDrawerOpen(false);
  }, [send]);

  // Resume an existing session
  const resumeSession = useCallback((session: Session) => {
    setCurrentSession(session);
    setMessages([]); // Clear messages while loading
    // Request historical messages for this session
    send({ type: 'get-session-messages', sessionId: session.id });
    // Subscribe to future updates for this session
    send({ type: 'subscribe', sessionId: session.id });
    setDrawerOpen(false);
  }, [send]);

  // Send a message
  const handleSendMessage = useCallback((content: string) => {
    // Add user message to list
    setMessages((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        role: 'user',
        content,
        timestamp: new Date(),
      },
    ]);

    if (!currentSession) {
      // Store the message to send after session is created
      pendingMessageRef.current = content;
      // Start a new session with a default path
      send({ type: 'start', projectPath: '/root' });
    } else {
      // Send to server immediately
      send({ type: 'input', sessionId: currentSession.id, content });
      setIsStreaming(true);
    }
  }, [currentSession, send]);

  // Connection status indicator
  const StatusIndicator = useMemo(() => {
    const statusConfig: Record<ConnectionStatus, { icon: React.ReactNode; color: string; label: string }> = {
      connected: { icon: <Wifi className="h-4 w-4" />, color: 'text-green-500', label: 'Connected' },
      connecting: { icon: <Loader2 className="h-4 w-4 animate-spin" />, color: 'text-yellow-500', label: 'Connecting' },
      disconnected: { icon: <WifiOff className="h-4 w-4" />, color: 'text-red-500', label: 'Disconnected' },
      error: { icon: <WifiOff className="h-4 w-4" />, color: 'text-red-500', label: 'Error' },
    };

    const config = statusConfig[status];
    return (
      <div className={cn('flex items-center gap-1', config.color)} title={config.label}>
        {config.icon}
      </div>
    );
  }, [status]);

  // Show loading while initializing
  if (!isInitialized) {
    return (
      <div className="flex items-center justify-center h-screen bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="flex flex-col h-screen bg-background">
      {/* Login Dialog */}
      <LoginDialog
        open={showLogin}
        onLogin={handleLogin}
        error={authError}
        isConnecting={status === 'connecting'}
      />

      {/* Error Toast */}
      {error && (
        <div className="fixed top-4 left-4 right-4 z-50 animate-slide-down">
          <div className="bg-destructive text-destructive-foreground px-4 py-3 rounded-lg shadow-lg flex items-center justify-between">
            <span className="text-sm">{error}</span>
            <button
              onClick={() => setError(null)}
              className="ml-4 hover:opacity-70"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Header */}
      <header className="flex items-center justify-between px-4 py-3 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
        <Drawer open={drawerOpen} onOpenChange={setDrawerOpen}>
          <DrawerTrigger asChild>
            <Button variant="ghost" size="icon" disabled={!isConnected}>
              <Menu className="h-5 w-5" />
            </Button>
          </DrawerTrigger>
          <DrawerContent className="max-h-[85vh]">
            <DrawerHeader>
              <DrawerTitle>Sessions</DrawerTitle>
            </DrawerHeader>
            <div className="px-4 pb-8 overflow-y-auto">
              {/* New Session Button */}
              <Button
                variant="outline"
                className="w-full mb-4 justify-start gap-2"
                onClick={() => startNewSession('/root')}
              >
                <Plus className="h-4 w-4" />
                New Session
              </Button>

              {/* Projects */}
              {projects.length > 0 && (
                <div className="mb-4">
                  <h3 className="text-sm font-medium text-muted-foreground mb-2">
                    Projects
                  </h3>
                  <div className="space-y-1">
                    {projects.map((project) => (
                      <Button
                        key={project.id}
                        variant="ghost"
                        className="w-full justify-start gap-2 h-auto py-2"
                        onClick={() => startNewSession(project.path)}
                      >
                        <FolderOpen className="h-4 w-4 shrink-0" />
                        <div className="text-left truncate">
                          <div className="font-medium">{project.name}</div>
                          <div className="text-xs text-muted-foreground">
                            {project.sessionCount} sessions
                          </div>
                        </div>
                      </Button>
                    ))}
                  </div>
                </div>
              )}

              {/* Recent Sessions */}
              {sessions.length > 0 && (
                <div>
                  <h3 className="text-sm font-medium text-muted-foreground mb-2">
                    Recent Sessions
                  </h3>
                  <div className="space-y-1">
                    {sessions.slice(0, 10).map((session) => (
                      <Button
                        key={session.id}
                        variant="ghost"
                        className={cn(
                          'w-full justify-start gap-2 h-auto py-2',
                          currentSession?.id === session.id && 'bg-accent'
                        )}
                        onClick={() => resumeSession(session)}
                      >
                        <div className="text-left truncate flex-1">
                          <div className="font-medium">
                            {session.projectName}
                          </div>
                          <div className="text-xs text-muted-foreground truncate">
                            {truncate(session.lastMessage, 50)}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {formatDate(session.updatedAt)}
                          </div>
                        </div>
                      </Button>
                    ))}
                  </div>
                </div>
              )}

              {sessions.length === 0 && projects.length === 0 && (
                <div className="text-center text-muted-foreground py-8">
                  No sessions yet. Start a new one!
                </div>
              )}

              {/* Logout button */}
              <div className="mt-6 pt-4 border-t">
                <Button
                  variant="ghost"
                  className="w-full justify-start gap-2 text-muted-foreground"
                  onClick={handleLogout}
                >
                  <LogOut className="h-4 w-4" />
                  Disconnect
                </Button>
              </div>
            </div>
          </DrawerContent>
        </Drawer>

        {/* Title */}
        <div className="flex-1 text-center">
          <h1 className="font-semibold truncate">
            {currentSession?.projectName || 'Claude Code Mobile'}
          </h1>
          {currentSession && (
            <p className="text-xs text-muted-foreground">
              {currentSession.messageCount} messages
            </p>
          )}
        </div>

        {/* Status & Settings */}
        <div className="flex items-center gap-2">
          {StatusIndicator}
          <Button
            variant="ghost"
            size="icon"
            onClick={() => {
              triggerHaptic();
              setSettingsOpen(true);
            }}
          >
            <Settings className="h-5 w-5" />
          </Button>
        </div>
      </header>

      {/* Settings Drawer */}
      <SettingsDrawer open={settingsOpen} onOpenChange={setSettingsOpen} />

      {/* Messages */}
      <MessageList
        messages={messages}
        isStreaming={isStreaming}
        streamingContent={streamingContent}
      />

      {/* Input */}
      <MessageInput
        onSend={handleSendMessage}
        disabled={!isConnected}
        placeholder={
          !token
            ? 'Enter API key to connect...'
            : isConnected
              ? 'Ask Claude...'
              : 'Connecting...'
        }
      />
    </div>
  );
}
