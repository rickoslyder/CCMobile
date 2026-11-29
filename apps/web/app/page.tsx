'use client';

import { useState, useCallback, useMemo, useEffect, useRef, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { Menu, Plus, FolderOpen, Settings, Wifi, WifiOff, Loader2, LogOut, GitBranch, FileCode } from 'lucide-react';
import { useWebSocket, type ConnectionStatus } from '@/hooks/use-websocket';
import { useOfflineQueue } from '@/hooks/use-offline-queue';
import { useSettings } from '@/hooks/use-settings';
import { MessageList } from '@/components/chat/message-list';
import { MessageInput } from '@/components/chat/message-input';
import { LoginDialog } from '@/components/auth/login-dialog';
import { SettingsDrawer } from '@/components/settings/settings-drawer';
import { FileBrowserDrawer } from '@/components/files/file-browser-drawer';
import { GitStatusDrawer } from '@/components/git/git-status-drawer';
import { Button } from '@/components/ui/button';
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from '@/components/ui/drawer';
import { cn, formatDate, truncate } from '@/lib/utils';
import type { Session, Project, ParsedMessage, ServerMessage, ClientMessage, FileEntry, GitStatus } from '@claude-code-mobile/shared';

const TOKEN_STORAGE_KEY = 'ccm-api-token';
const LAST_SESSION_KEY = 'ccm-last-session';

interface PendingWaiter<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class PendingRpcMap<T> {
  private readonly waiters = new Map<string, PendingWaiter<T>[]>();

  add(
    key: string,
    timeoutMs: number,
    onTimeout: (resolve: (value: T) => void, reject: (err: Error) => void) => void
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry: PendingWaiter<T> = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.removeEntry(key, entry);
          onTimeout(resolve, reject);
        }, timeoutMs),
      };
      const list = this.waiters.get(key) ?? [];
      list.push(entry);
      this.waiters.set(key, list);
    });
  }

  resolveNext(key: string, value: T): boolean {
    const list = this.waiters.get(key);
    if (!list || list.length === 0) return false;
    const entry = list.shift();
    if (list.length === 0) {
      this.waiters.delete(key);
    }
    if (!entry) return false;
    clearTimeout(entry.timer);
    entry.resolve(value);
    return true;
  }

  rejectAll(reason: string): void {
    const error = new Error(reason);
    for (const list of this.waiters.values()) {
      for (const entry of list) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
    }
    this.waiters.clear();
  }

  private removeEntry(key: string, target: PendingWaiter<T>): void {
    const list = this.waiters.get(key);
    if (!list) return;
    const idx = list.indexOf(target);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) this.waiters.delete(key);
  }
}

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

function LoadingFallback() {
  return (
    <div className="flex items-center justify-center h-screen bg-background">
      <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
    </div>
  );
}

export default function HomePage() {
  return (
    <Suspense fallback={<LoadingFallback />}>
      <HomePageContent />
    </Suspense>
  );
}

function HomePageContent() {
  const searchParams = useSearchParams();
  const { settings, triggerHaptic } = useSettings();

  const [token, setToken] = useState<string>('');
  const [showLogin, setShowLogin] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isInitialized, setIsInitialized] = useState(false);

  const [sessions, setSessions] = useState<Session[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [currentSession, setCurrentSession] = useState<Session | null>(null);
  const [messages, setMessages] = useState<ParsedMessage[]>([]);
  const [streamingContent, setStreamingContent] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [filesBrowserOpen, setFilesBrowserOpen] = useState(false);
  const [gitStatusOpen, setGitStatusOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingSessionLoad, setPendingSessionLoad] = useState<string | null>(null);

  const currentSessionRef = useRef<Session | null>(null);
  const streamingContentRef = useRef('');
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    currentSessionRef.current = currentSession;
  }, [currentSession]);

  useEffect(() => {
    streamingContentRef.current = streamingContent;
  }, [streamingContent]);

  const sendRef = useRef<((msg: ClientMessage) => boolean) | null>(null);
  const pendingMessageRef = useRef<string | null>(null);

  const offlineSendAdapter = useCallback(async (msg: ClientMessage): Promise<boolean> => {
    return Boolean(sendRef.current?.(msg));
  }, []);
  const {
    isOnline,
    enqueueMessage: enqueueOfflineMessage,
    syncPendingMessages,
    cacheSession,
  } = useOfflineQueue(offlineSendAdapter);

  const fileListRpcRef = useRef(new PendingRpcMap<FileEntry[]>());
  const fileReadRpcRef = useRef(new PendingRpcMap<string>());
  const fileWriteRpcRef = useRef(new PendingRpcMap<void>());
  const gitStatusRpcRef = useRef(new PendingRpcMap<GitStatus>());
  const gitDiffRpcRef = useRef(new PendingRpcMap<string>());

  const rejectAllPendingRpcs = useCallback((reason: string) => {
    fileListRpcRef.current.rejectAll(reason);
    fileReadRpcRef.current.rejectAll(reason);
    fileWriteRpcRef.current.rejectAll(reason);
    gitStatusRpcRef.current.rejectAll(reason);
    gitDiffRpcRef.current.rejectAll(reason);
  }, []);

  const showTransientError = useCallback((msg: string) => {
    setError(msg);
    if (errorTimerRef.current !== null) {
      clearTimeout(errorTimerRef.current);
    }
    errorTimerRef.current = setTimeout(() => {
      errorTimerRef.current = null;
      setError(null);
    }, 5000);
  }, []);

  // Clean up all timers and pending RPCs on unmount
  useEffect(() => {
    return () => {
      if (errorTimerRef.current !== null) {
        clearTimeout(errorTimerRef.current);
        errorTimerRef.current = null;
      }
      rejectAllPendingRpcs('Component unmounted');
    };
  }, [rejectAllPendingRpcs]);

  useEffect(() => {
    const stored = getStoredToken();
    if (stored) {
      setToken(stored);
    } else {
      setShowLogin(true);
    }

    const urlSession = searchParams.get('session');
    const storedSession = localStorage.getItem(LAST_SESSION_KEY);

    if (urlSession) {
      setPendingSessionLoad(urlSession);
    } else if (storedSession && settings.autoResumeSession) {
      setPendingSessionLoad(storedSession);
    }

    setIsInitialized(true);
  }, [searchParams, settings.autoResumeSession]);

  useEffect(() => {
    if (currentSession) {
      const url = new URL(window.location.href);
      url.searchParams.set('session', currentSession.id);
      window.history.replaceState({}, '', url.toString());
      localStorage.setItem(LAST_SESSION_KEY, currentSession.id);
    }
  }, [currentSession]);

  useEffect(() => {
    if (pendingSessionLoad && sessions.length > 0 && !currentSession) {
      const session = sessions.find((s) => s.id === pendingSessionLoad);
      if (session) {
        setCurrentSession(session);
        setMessages([]);
        setIsLoadingMessages(true);
        sendRef.current?.({ type: 'get-session-messages', sessionId: session.id });
        sendRef.current?.({ type: 'subscribe', sessionId: session.id });
        setPendingSessionLoad(null);
      } else {
        setPendingSessionLoad(null);
      }
    }
  }, [pendingSessionLoad, sessions, currentSession]);

  const handleMessage = useCallback(
    (message: ServerMessage) => {
      switch (message.type) {
        case 'connected':
          setAuthError(null);
          setShowLogin(false);
          sendRef.current?.({ type: 'list-sessions' });
          sendRef.current?.({ type: 'list-projects' });
          void syncPendingMessages();
          break;

        case 'sessions-list':
          setSessions(message.sessions);
          break;

        case 'projects-list':
          setProjects(message.projects);
          break;

        case 'session-messages': {
          if (currentSessionRef.current?.id !== message.sessionId) {
            break;
          }
          const normalized = message.messages.map((m) => ({
            ...m,
            timestamp: new Date(m.timestamp),
          }));
          setMessages(normalized);
          setIsLoadingMessages(false);
          void cacheSession(message.sessionId, normalized);
          break;
        }

        case 'session-created': {
          const curr = currentSessionRef.current;
          const isResume = curr?.id === message.sessionId;

          if (!isResume) {
            const newSession: Session = {
              id: message.sessionId,
              projectId: '',
              projectPath: message.projectPath,
              projectName: message.projectPath.split('/').pop() || 'Unknown',
              lastMessage: '',
              lastMessageTimestamp: new Date().toISOString(),
              messageCount: 0,
              status: 'running',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            setCurrentSession(newSession);
            setMessages([]);
            setSessions((prev) => [newSession, ...prev.filter((s) => s.id !== message.sessionId)]);
          }

          const pendingMessage = pendingMessageRef.current;
          if (pendingMessage) {
            sendRef.current?.({
              type: 'input',
              sessionId: message.sessionId,
              content: pendingMessage,
            });
            pendingMessageRef.current = null;
            setIsStreaming(true);
          }
          break;
        }

        case 'output':
          if (currentSessionRef.current?.id !== message.sessionId) {
            break;
          }
          if (message.stream) {
            setStreamingContent((prev) => prev + message.content);
          } else {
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

        case 'session-ended': {
          const currSession = currentSessionRef.current;
          const currStreaming = streamingContentRef.current;
          if (currSession?.id === message.sessionId) {
            setIsStreaming(false);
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
        }

        case 'file-list':
          fileListRpcRef.current.resolveNext(message.path, message.files);
          break;

        case 'file-content':
          fileReadRpcRef.current.resolveNext(message.path, message.content);
          break;

        case 'file-saved':
          fileWriteRpcRef.current.resolveNext(message.path, undefined);
          break;

        case 'git-status-result':
          gitStatusRpcRef.current.resolveNext(message.projectPath, message.status);
          break;

        case 'git-diff-result': {
          const key = message.file ? `${message.projectPath}:${message.file}` : message.projectPath;
          gitDiffRpcRef.current.resolveNext(key, message.diff);
          break;
        }

        case 'error':
          console.error('[App] Server error:', message.message);
          if (message.code === 'AUTH_REQUIRED') {
            setAuthError('Invalid API key. Please try again.');
            setShowLogin(true);
            setToken('');
            setStoredToken('');
          } else {
            showTransientError(message.message);
          }
          break;

        case 'ack':
        case 'pong':
        case 'status':
          break;
      }
    },
    [cacheSession, showTransientError, syncPendingMessages]
  );

  const handleStatusChange = useCallback(
    (newStatus: ConnectionStatus) => {
      if (newStatus === 'error' || newStatus === 'disconnected' || newStatus === 'reconnecting') {
        rejectAllPendingRpcs('WebSocket disconnected');
        setIsStreaming(false);
        const currentStreaming = streamingContentRef.current;
        if (currentStreaming) {
          setMessages((prev) => [
            ...prev,
            {
              id: crypto.randomUUID(),
              role: 'assistant',
              content: currentStreaming + '\n\n*(Connection lost)*',
              timestamp: new Date(),
            },
          ]);
          setStreamingContent('');
        }
      }
    },
    [rejectAllPendingRpcs]
  );

  const wsUrl = settings.wsUrlOverride || process.env.NEXT_PUBLIC_WS_URL;
  const { status, send, isConnected, disconnect } = useWebSocket({
    url: wsUrl,
    token,
    onMessage: handleMessage,
    onStatusChange: handleStatusChange,
    maxReconnectAttempts: token ? 10 : 0,
  });

  useEffect(() => {
    sendRef.current = send;
  }, [send]);

  const defaultProjectPath = projects[0]?.path || '/root';

  const handleLogin = useCallback((newToken: string) => {
    setToken(newToken);
    setStoredToken(newToken);
    setAuthError(null);
  }, []);

  const handleLogout = useCallback(() => {
    disconnect();
    rejectAllPendingRpcs('Logged out');
    setToken('');
    setStoredToken('');
    setShowLogin(true);
    setSessions([]);
    setProjects([]);
    setCurrentSession(null);
    setMessages([]);
  }, [disconnect, rejectAllPendingRpcs]);

  const startNewSession = useCallback(
    (projectPath: string) => {
      if (currentSessionRef.current) {
        send({ type: 'unsubscribe', sessionId: currentSessionRef.current.id });
      }
      setStreamingContent('');
      setIsStreaming(false);
      send({ type: 'start', projectPath });
      setDrawerOpen(false);
    },
    [send]
  );

  const resumeSession = useCallback(
    (session: Session) => {
      const prevSession = currentSessionRef.current;
      if (prevSession && prevSession.id !== session.id) {
        send({ type: 'unsubscribe', sessionId: prevSession.id });
      }
      setCurrentSession(session);
      setStreamingContent('');
      setIsStreaming(false);
      setMessages([]);
      setIsLoadingMessages(true);
      send({ type: 'get-session-messages', sessionId: session.id });
      send({ type: 'subscribe', sessionId: session.id });
      setDrawerOpen(false);
    },
    [send]
  );

  const handleSendMessage = useCallback(
    (content: string) => {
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
        pendingMessageRef.current = content;
        send({ type: 'start', projectPath: defaultProjectPath });
      } else if (!isOnline) {
        void enqueueOfflineMessage({ type: 'input', sessionId: currentSession.id, content });
      } else {
        send({ type: 'input', sessionId: currentSession.id, content });
        setIsStreaming(true);
      }
    },
    [currentSession, defaultProjectPath, enqueueOfflineMessage, isOnline, send]
  );

  const handleListFiles = useCallback(
    async (path: string): Promise<FileEntry[]> => {
      const promise = fileListRpcRef.current.add(path, 10_000, (resolve) => resolve([]));
      send({ type: 'list-files', path });
      return promise;
    },
    [send]
  );

  const handleReadFile = useCallback(
    async (path: string): Promise<string> => {
      const promise = fileReadRpcRef.current.add(path, 10_000, (_resolve, reject) =>
        reject(new Error('Read timeout'))
      );
      send({ type: 'read-file', path });
      return promise;
    },
    [send]
  );

  const handleWriteFile = useCallback(
    async (path: string, content: string): Promise<void> => {
      const promise = fileWriteRpcRef.current.add(path, 10_000, (_resolve, reject) =>
        reject(new Error('Write timeout'))
      );
      send({ type: 'write-file', path, content });
      return promise;
    },
    [send]
  );

  const handleGetGitStatus = useCallback(
    async (path: string): Promise<GitStatus> => {
      const promise = gitStatusRpcRef.current.add(path, 10_000, (resolve) =>
        resolve({
          current: null,
          tracking: null,
          ahead: 0,
          behind: 0,
          staged: [],
          modified: [],
          deleted: [],
          untracked: [],
          conflicted: [],
        })
      );
      send({ type: 'git-status', projectPath: path });
      return promise;
    },
    [send]
  );

  const handleGetGitDiff = useCallback(
    async (path: string, file?: string): Promise<string> => {
      const key = file ? `${path}:${file}` : path;
      const promise = gitDiffRpcRef.current.add(key, 10_000, (resolve) => resolve(''));
      send({ type: 'git-diff', projectPath: path, file });
      return promise;
    },
    [send]
  );

  const StatusIndicator = useMemo(() => {
    const statusConfig: Record<ConnectionStatus, { icon: React.ReactNode; color: string; label: string }> = {
      connected: { icon: <Wifi className="h-4 w-4" />, color: 'text-green-500', label: 'Connected' },
      connecting: { icon: <Loader2 className="h-4 w-4 animate-spin" />, color: 'text-yellow-500', label: 'Connecting' },
      authenticating: { icon: <Loader2 className="h-4 w-4 animate-spin" />, color: 'text-yellow-500', label: 'Authenticating' },
      reconnecting: { icon: <Loader2 className="h-4 w-4 animate-spin" />, color: 'text-orange-500', label: 'Reconnecting' },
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

  if (!isInitialized) {
    return (
      <div className="flex items-center justify-center h-screen bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const isConnectingLike = status === 'connecting' || status === 'authenticating';

  return (
    <div className="flex flex-col h-screen bg-background">
      <LoginDialog
        open={showLogin}
        onLogin={handleLogin}
        error={authError}
        isConnecting={isConnectingLike}
      />

      {error && (
        <div className="fixed top-4 left-4 right-4 z-50 animate-slide-down">
          <div className="bg-destructive text-destructive-foreground px-4 py-3 rounded-lg shadow-lg flex items-center justify-between">
            <span className="text-sm">{error}</span>
            <button onClick={() => setError(null)} className="ml-4 hover:opacity-70">
              ✕
            </button>
          </div>
        </div>
      )}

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
              <Button
                variant="outline"
                className="w-full mb-4 justify-start gap-2"
                onClick={() => startNewSession(defaultProjectPath)}
              >
                <Plus className="h-4 w-4" />
                New Session
              </Button>

              {projects.length > 0 && (
                <div className="mb-4">
                  <h3 className="text-sm font-medium text-muted-foreground mb-2">Projects</h3>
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
                          <div className="font-medium">{session.projectName}</div>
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

        <div className="flex-1 text-center">
          <h1 className="font-semibold truncate">
            {currentSession?.projectName || 'Claude Code Mobile'}
          </h1>
          {currentSession && (
            <p className="text-xs text-muted-foreground">{messages.length} messages</p>
          )}
        </div>

        <div className="flex items-center gap-1">
          {StatusIndicator}
          <Button
            variant="ghost"
            size="icon"
            disabled={!isConnected || !currentSession}
            onClick={() => {
              triggerHaptic();
              setFilesBrowserOpen(true);
            }}
            title="Browse Files"
          >
            <FileCode className="h-5 w-5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            disabled={!isConnected || !currentSession}
            onClick={() => {
              triggerHaptic();
              setGitStatusOpen(true);
            }}
            title="Git Status"
          >
            <GitBranch className="h-5 w-5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => {
              triggerHaptic();
              setSettingsOpen(true);
            }}
            title="Settings"
          >
            <Settings className="h-5 w-5" />
          </Button>
        </div>
      </header>

      <SettingsDrawer open={settingsOpen} onOpenChange={setSettingsOpen} />

      <FileBrowserDrawer
        open={filesBrowserOpen}
        onOpenChange={setFilesBrowserOpen}
        projectPath={currentSession?.projectPath || null}
        onListFiles={handleListFiles}
        onReadFile={handleReadFile}
        onWriteFile={handleWriteFile}
      />

      <GitStatusDrawer
        open={gitStatusOpen}
        onOpenChange={setGitStatusOpen}
        projectPath={currentSession?.projectPath || null}
        onGetStatus={handleGetGitStatus}
        onGetDiff={handleGetGitDiff}
      />

      <MessageList
        messages={messages}
        isStreaming={isStreaming}
        streamingContent={streamingContent}
        showToolDetails={settings.showToolDetails}
        isLoading={isLoadingMessages}
      />

      <MessageInput
        onSend={handleSendMessage}
        disabled={!isConnected}
        placeholder={
          !token
            ? 'Enter API key to connect...'
            : isConnected
              ? 'Ask Claude...'
              : status === 'reconnecting'
                ? 'Reconnecting...'
                : 'Connecting...'
        }
      />
    </div>
  );
}
