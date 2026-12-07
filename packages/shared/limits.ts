// ============================================================================
// Canonical Resource, Payload & DoS Bounds (Single Source of Truth)
// ============================================================================

export const LIMITS = {
  /** Maximum WebSocket frame payload in bytes (1 MiB) */
  MAX_WS_PAYLOAD_BYTES: 1024 * 1024,
  /** Maximum file size returned by read-file (2 MiB) */
  MAX_FILE_READ_BYTES: 2 * 1024 * 1024,
  /** Maximum file size accepted by write-file (768 KiB, strictly <= MAX_WS_PAYLOAD_BYTES with framing headroom) */
  MAX_FILE_WRITE_BYTES: 768 * 1024,
  /** Maximum JSONL session file size parsed on disk (20 MiB) */
  MAX_SESSION_FILE_BYTES: 20 * 1024 * 1024,
  /** Maximum directory entries returned by list-files */
  MAX_DIR_ENTRIES: 1000,
  /** Maximum git diff size returned in bytes (2 MiB) */
  MAX_GIT_DIFF_BYTES: 2 * 1024 * 1024,
  /** Maximum characters in a single prompt/input message */
  MAX_PROMPT_CHARS: 256 * 1024,
  /** Maximum characters in a filesystem path argument */
  MAX_PATH_CHARS: 4096,
  /** Maximum characters in a session/idempotency identifier */
  MAX_ID_CHARS: 128,
  /** Maximum characters in a project identifier */
  MAX_PROJECT_ID_CHARS: 256,
  /** Maximum session subscriptions per WebSocket client */
  MAX_SUBSCRIPTIONS_PER_CLIENT: 64,
  /** Default concurrent Claude processes */
  DEFAULT_MAX_CONCURRENT_SESSIONS: 5,
  /** Hard ceiling for MAX_SESSIONS config */
  MAX_CONCURRENT_SESSIONS_HARD_CAP: 32,
  /** Maximum buffered bytes for an incomplete stdout line */
  MAX_STDOUT_LINE_BUFFER_BYTES: 1024 * 1024,
  /** Maximum buffered bytes for an incomplete stderr line */
  MAX_STDERR_LINE_BUFFER_BYTES: 256 * 1024,
  /** Maximum entries held in the client offline/outgoing queue */
  MAX_OFFLINE_QUEUE_ITEMS: 200,
  /** Maximum retry attempts for a queued offline message */
  MAX_OFFLINE_RETRY_ATTEMPTS: 5,
  /** Maximum push subscriptions retained in store */
  MAX_PUSH_SUBSCRIPTIONS: 200,
  /** Maximum push endpoint URL length */
  MAX_PUSH_ENDPOINT_CHARS: 2048,
  /** Maximum idempotency keys cached server-side */
  MAX_IDEMPOTENCY_KEYS: 2048,
  /** Retention TTL for server-side idempotency keys (10 min) */
  IDEMPOTENCY_TTL_MS: 10 * 60 * 1000,
  /** WebSocket server ping/pong heartbeat interval */
  WS_HEARTBEAT_INTERVAL_MS: 30_000,
  /** Sliding-window per-connection WebSocket message cap */
  MAX_WS_MESSAGES_PER_WINDOW: 240,
  /** Sliding-window duration in ms */
  WS_RATE_WINDOW_MS: 10_000,
  /** Maximum path segments considered during dash-encoded path decoding */
  MAX_PATH_DECODE_SEGMENTS: 64,
  /** Maximum recursive probes during dash-encoded path decoding */
  MAX_PATH_DECODE_STEPS: 256,
} as const;
