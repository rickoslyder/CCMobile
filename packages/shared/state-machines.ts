// ============================================================================
// Canonical State Machines & Policy Tables (Single Source of Truth)
// Exported directly to Lean 4 for formal verification (zero shadow copies).
// ============================================================================

// ----------------------------------------------------------------------------
// 1. Process Lifecycle State Machine
// ----------------------------------------------------------------------------

export const PROCESS_LIFECYCLE_STATES = [
  'idle',
  'starting',
  'running',
  'interrupting',
  'exited',
  'failed',
] as const;

export type ProcessLifecycleState = (typeof PROCESS_LIFECYCLE_STATES)[number];

export const PROCESS_LIFECYCLE_EVENTS = [
  'spawn',
  'spawn_ok',
  'spawn_err',
  'interrupt',
  'sigkill',
  'exit_ok',
  'exit_err',
] as const;

export type ProcessLifecycleEvent = (typeof PROCESS_LIFECYCLE_EVENTS)[number];

export const PROCESS_TRANSITION_TABLE: Readonly<
  Record<ProcessLifecycleState, Readonly<Partial<Record<ProcessLifecycleEvent, ProcessLifecycleState>>>>
> = {
  idle: {
    spawn: 'starting',
  },
  starting: {
    spawn_ok: 'running',
    spawn_err: 'failed',
    interrupt: 'interrupting',
    exit_ok: 'exited',
    exit_err: 'failed',
  },
  running: {
    interrupt: 'interrupting',
    exit_ok: 'exited',
    exit_err: 'failed',
  },
  interrupting: {
    sigkill: 'interrupting',
    exit_ok: 'exited',
    exit_err: 'exited',
  },
  exited: {},
  failed: {},
};

export function transitionProcess(
  state: ProcessLifecycleState,
  event: ProcessLifecycleEvent
): ProcessLifecycleState | null {
  return PROCESS_TRANSITION_TABLE[state][event] ?? null;
}

export function isProcessTerminal(state: ProcessLifecycleState): boolean {
  return state === 'exited' || state === 'failed';
}

export function processHoldsChild(state: ProcessLifecycleState): boolean {
  return state === 'starting' || state === 'running' || state === 'interrupting';
}

export function processAcceptsInput(state: ProcessLifecycleState): boolean {
  return state === 'running';
}

// ----------------------------------------------------------------------------
// 2. Session Lifecycle State Machine
// ----------------------------------------------------------------------------

export const SESSION_LIFECYCLE_STATES = [
  'detached',
  'attached',
  'closing',
  'closed',
] as const;

export type SessionLifecycleState = (typeof SESSION_LIFECYCLE_STATES)[number];

export const SESSION_LIFECYCLE_EVENTS = [
  'attach',
  'detach_last',
  'close_req',
  'close_done',
] as const;

export type SessionLifecycleEvent = (typeof SESSION_LIFECYCLE_EVENTS)[number];

export const SESSION_TRANSITION_TABLE: Readonly<
  Record<SessionLifecycleState, Readonly<Partial<Record<SessionLifecycleEvent, SessionLifecycleState>>>>
> = {
  detached: {
    attach: 'attached',
    close_req: 'closing',
  },
  attached: {
    attach: 'attached',
    detach_last: 'detached',
    close_req: 'closing',
  },
  closing: {
    close_done: 'closed',
  },
  closed: {},
};

export function transitionSession(
  state: SessionLifecycleState,
  event: SessionLifecycleEvent
): SessionLifecycleState | null {
  return SESSION_TRANSITION_TABLE[state][event] ?? null;
}

export function isSessionTerminal(state: SessionLifecycleState): boolean {
  return state === 'closed';
}

// ----------------------------------------------------------------------------
// 3. WebSocket Connection State Machine
// ----------------------------------------------------------------------------

export const WS_CONNECTION_STATES = [
  'disconnected',
  'connecting',
  'authenticating',
  'connected',
  'reconnecting',
] as const;

export type WsConnectionState = (typeof WS_CONNECTION_STATES)[number];

export const WS_CONNECTION_EVENTS = [
  'connect',
  'socket_open',
  'auth_ok',
  'auth_fail',
  'socket_close',
  'reconnect_tick',
  'disconnect',
] as const;

export type WsConnectionEvent = (typeof WS_CONNECTION_EVENTS)[number];

export const WS_TRANSITION_TABLE: Readonly<
  Record<WsConnectionState, Readonly<Partial<Record<WsConnectionEvent, WsConnectionState>>>>
> = {
  disconnected: {
    connect: 'connecting',
  },
  connecting: {
    socket_open: 'authenticating',
    socket_close: 'reconnecting',
    auth_fail: 'disconnected',
    disconnect: 'disconnected',
  },
  authenticating: {
    auth_ok: 'connected',
    auth_fail: 'disconnected',
    socket_close: 'reconnecting',
    disconnect: 'disconnected',
  },
  connected: {
    socket_close: 'reconnecting',
    auth_fail: 'disconnected',
    disconnect: 'disconnected',
  },
  reconnecting: {
    reconnect_tick: 'connecting',
    connect: 'connecting',
    auth_fail: 'disconnected',
    disconnect: 'disconnected',
  },
};

export function transitionWsConnection(
  state: WsConnectionState,
  event: WsConnectionEvent
): WsConnectionState | null {
  return WS_TRANSITION_TABLE[state][event] ?? null;
}

export function wsCanSendAuthenticated(state: WsConnectionState): boolean {
  return state === 'connected';
}

export function isCurrentGeneration(activeGeneration: number, eventGeneration: number): boolean {
  return activeGeneration > 0 && activeGeneration === eventGeneration;
}

// ----------------------------------------------------------------------------
// 4. Offline Queue Item State Machine
// ----------------------------------------------------------------------------

export const QUEUE_ITEM_STATES = [
  'queued',
  'sending',
  'acked',
  'failed',
] as const;

export type QueueItemState = (typeof QUEUE_ITEM_STATES)[number];

export const QUEUE_ITEM_EVENTS = [
  'dispatch',
  'ack',
  'nack_retry',
  'nack_fatal',
  'recover_inflight',
] as const;

export type QueueItemEvent = (typeof QUEUE_ITEM_EVENTS)[number];

export const QUEUE_TRANSITION_TABLE: Readonly<
  Record<QueueItemState, Readonly<Partial<Record<QueueItemEvent, QueueItemState>>>>
> = {
  queued: {
    dispatch: 'sending',
    nack_fatal: 'failed',
  },
  sending: {
    ack: 'acked',
    nack_retry: 'queued',
    nack_fatal: 'failed',
    recover_inflight: 'queued',
  },
  acked: {},
  failed: {},
};

export function transitionQueueItem(
  state: QueueItemState,
  event: QueueItemEvent
): QueueItemState | null {
  return QUEUE_TRANSITION_TABLE[state][event] ?? null;
}

export function isQueueItemTerminal(state: QueueItemState): boolean {
  return state === 'acked' || state === 'failed';
}

// ----------------------------------------------------------------------------
// 5. Client Message Auth & Path-Jail Policy Table
// ----------------------------------------------------------------------------

export const CLIENT_MESSAGE_TYPES = [
  'input',
  'start',
  'stop',
  'subscribe',
  'unsubscribe',
  'list-sessions',
  'list-projects',
  'get-session-messages',
  'read-file',
  'write-file',
  'list-files',
  'git-status',
  'git-diff',
  'ping',
] as const;

export type ClientMessageType = (typeof CLIENT_MESSAGE_TYPES)[number];

export interface ClientMessagePolicy {
  readonly requiresAuth: boolean;
  readonly requiresPathJail: boolean;
  readonly mutatesState: boolean;
}

export const CLIENT_MESSAGE_POLICY: Readonly<Record<ClientMessageType, ClientMessagePolicy>> = {
  input: { requiresAuth: true, requiresPathJail: false, mutatesState: true },
  start: { requiresAuth: true, requiresPathJail: true, mutatesState: true },
  stop: { requiresAuth: true, requiresPathJail: false, mutatesState: true },
  subscribe: { requiresAuth: true, requiresPathJail: false, mutatesState: false },
  unsubscribe: { requiresAuth: true, requiresPathJail: false, mutatesState: false },
  'list-sessions': { requiresAuth: true, requiresPathJail: false, mutatesState: false },
  'list-projects': { requiresAuth: true, requiresPathJail: false, mutatesState: false },
  'get-session-messages': { requiresAuth: true, requiresPathJail: false, mutatesState: false },
  'read-file': { requiresAuth: true, requiresPathJail: true, mutatesState: false },
  'write-file': { requiresAuth: true, requiresPathJail: true, mutatesState: true },
  'list-files': { requiresAuth: true, requiresPathJail: true, mutatesState: false },
  'git-status': { requiresAuth: true, requiresPathJail: true, mutatesState: false },
  'git-diff': { requiresAuth: true, requiresPathJail: true, mutatesState: false },
  ping: { requiresAuth: true, requiresPathJail: false, mutatesState: false },
};

export function isMessageAuthorized(
  authenticated: boolean,
  messageType: ClientMessageType
): boolean {
  const policy = CLIENT_MESSAGE_POLICY[messageType];
  return !policy.requiresAuth || authenticated;
}

export function messageRequiresPathJail(messageType: ClientMessageType): boolean {
  return CLIENT_MESSAGE_POLICY[messageType].requiresPathJail;
}

export function messageMutatesState(messageType: ClientMessageType): boolean {
  return CLIENT_MESSAGE_POLICY[messageType].mutatesState;
}

// ----------------------------------------------------------------------------
// 6. Path-Containment Boundary Classification & Pure Prefix/Separator Guard
// ----------------------------------------------------------------------------

export const PATH_BOUNDARY_CLASSES = [
  'exact_match',
  'child_with_sep',
  'sibling_prefix_collision',
  'outside',
  'has_nul',
  'relative_input',
  'unnormalized_segment',
  'symlink_escape',
] as const;

export type PathBoundaryClass = (typeof PATH_BOUNDARY_CLASSES)[number];

export const PATH_BOUNDARY_ALLOW_TABLE: Readonly<Record<PathBoundaryClass, boolean>> = {
  exact_match: true,
  child_with_sep: true,
  sibling_prefix_collision: false,
  outside: false,
  has_nul: false,
  relative_input: false,
  unnormalized_segment: false,
  symlink_escape: false,
};

const UNNORMALIZED_PATH_SEGMENT_RE = /(?:^|\/)\.\.?(?:\/|$)/;

function stripTrailingSlashes(p: string): string {
  if (p === '/') return '/';
  let end = p.length;
  while (end > 1 && p.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1;
  }
  return p.slice(0, end);
}

/**
 * Classify a canonicalized POSIX path candidate against a canonicalized root.
 * Note: callers MUST resolve symlinks (via realpath) before calling this so that
 * symlink escapes are resolved to their real target or flagged as 'symlink_escape'.
 */
export function classifyNormalizedPath(
  canonicalRoot: string,
  canonicalCandidate: string,
  symlinkEscaped = false
): PathBoundaryClass {
  if (symlinkEscaped) {
    return 'symlink_escape';
  }
  if (canonicalRoot.includes('\0') || canonicalCandidate.includes('\0')) {
    return 'has_nul';
  }
  if (!canonicalRoot.startsWith('/') || !canonicalCandidate.startsWith('/')) {
    return 'relative_input';
  }
  if (
    UNNORMALIZED_PATH_SEGMENT_RE.test(canonicalRoot) ||
    UNNORMALIZED_PATH_SEGMENT_RE.test(canonicalCandidate)
  ) {
    return 'unnormalized_segment';
  }

  const root = stripTrailingSlashes(canonicalRoot);
  const candidate = stripTrailingSlashes(canonicalCandidate);

  if (candidate === root) {
    return 'exact_match';
  }
  if (root === '/') {
    return 'child_with_sep';
  }
  if (candidate.startsWith(root + '/')) {
    return 'child_with_sep';
  }
  if (candidate.startsWith(root)) {
    return 'sibling_prefix_collision';
  }
  return 'outside';
}

export function isNormalizedPathContained(
  canonicalRoot: string,
  canonicalCandidate: string,
  symlinkEscaped = false
): boolean {
  const cls = classifyNormalizedPath(canonicalRoot, canonicalCandidate, symlinkEscaped);
  return PATH_BOUNDARY_ALLOW_TABLE[cls];
}
