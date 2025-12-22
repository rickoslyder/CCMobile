'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import type { ClientMessage, ServerMessage } from '@claude-code-mobile/shared';

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'error';

interface UseWebSocketOptions {
  url?: string;
  token?: string;
  reconnectDelay?: number;
  maxReconnectAttempts?: number;
  onMessage?: (message: ServerMessage) => void;
  onStatusChange?: (status: ConnectionStatus) => void;
}

export function useWebSocket(options: UseWebSocketOptions = {}) {
  const {
    url = process.env.NEXT_PUBLIC_WS_URL || 'ws://localhost:8080',
    token = '',
    reconnectDelay = 3000,
    maxReconnectAttempts = 10,
    onMessage,
    onStatusChange,
  } = options;

  const [status, setStatus] = useState<ConnectionStatus>('disconnected');
  const [lastError, setLastError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const messageQueueRef = useRef<ClientMessage[]>([]);

  // Update status and notify
  const updateStatus = useCallback((newStatus: ConnectionStatus) => {
    setStatus(newStatus);
    onStatusChange?.(newStatus);
  }, [onStatusChange]);

  // Connect to WebSocket
  const connect = useCallback(() => {
    // Don't connect if already open or connecting
    if (wsRef.current?.readyState === WebSocket.OPEN ||
        wsRef.current?.readyState === WebSocket.CONNECTING) {
      return;
    }

    // Build URL with token
    const wsUrl = new URL(url);
    if (token) {
      wsUrl.searchParams.set('token', token);
    }

    console.log('[WS] Connecting to', wsUrl.toString());
    updateStatus('connecting');

    const ws = new WebSocket(wsUrl.toString());
    wsRef.current = ws;

    ws.onopen = () => {
      console.log('[WS] Connected');
      updateStatus('connected');
      reconnectAttemptsRef.current = 0;
      setLastError(null);

      // Send queued messages
      while (messageQueueRef.current.length > 0) {
        const msg = messageQueueRef.current.shift();
        if (msg) {
          ws.send(JSON.stringify(msg));
        }
      }
    };

    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data) as ServerMessage;
        onMessage?.(message);
      } catch (error) {
        console.error('[WS] Failed to parse message:', error);
      }
    };

    ws.onerror = (event) => {
      console.error('[WS] Error:', event);
      updateStatus('error');
      setLastError('Connection error');
    };

    ws.onclose = (event) => {
      console.log('[WS] Closed:', event.code, event.reason);
      wsRef.current = null;

      if (event.code === 4001) {
        // Authentication required
        updateStatus('error');
        setLastError('Authentication required');
        return;
      }

      updateStatus('disconnected');

      // Attempt reconnection
      if (reconnectAttemptsRef.current < maxReconnectAttempts) {
        reconnectAttemptsRef.current++;
        const delay = reconnectDelay * Math.min(reconnectAttemptsRef.current, 5);
        console.log(`[WS] Reconnecting in ${delay}ms (attempt ${reconnectAttemptsRef.current})`);

        reconnectTimeoutRef.current = setTimeout(connect, delay);
      } else {
        setLastError('Max reconnection attempts reached');
      }
    };
  }, [url, token, reconnectDelay, maxReconnectAttempts, updateStatus, onMessage]);

  // Disconnect from WebSocket
  const disconnect = useCallback(() => {
    console.log('[WS] Disconnecting...');

    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
    }

    reconnectAttemptsRef.current = maxReconnectAttempts; // Prevent reconnection

    if (wsRef.current) {
      wsRef.current.close(1000, 'User disconnect');
      wsRef.current = null;
    }

    // Clear queued messages to prevent stale messages on reconnect
    messageQueueRef.current = [];

    updateStatus('disconnected');
  }, [maxReconnectAttempts, updateStatus]);

  // Send a message
  const send = useCallback((message: ClientMessage) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(message));
    } else {
      // Queue message for when connection is restored
      messageQueueRef.current.push(message);
      console.log('[WS] Queued message (not connected)');
    }
  }, []);

  // Connect when token is available
  useEffect(() => {
    // Only connect if we have a token (or if maxReconnectAttempts > 0 which means auth is enabled)
    if (!token) {
      console.log('[WS] No token, skipping connection');
      return;
    }

    connect();

    return () => {
      disconnect();
    };
  }, [token, connect, disconnect]);

  return {
    status,
    lastError,
    send,
    connect,
    disconnect,
    isConnected: status === 'connected',
  };
}
