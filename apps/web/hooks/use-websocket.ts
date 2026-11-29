'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import {
  maskSensitiveUrl,
  parseServerMessage,
  validateWsUrl,
  type ClientMessage,
  type ServerMessage,
  type WsConnectionState,
} from '@claude-code-mobile/shared';
import { WsClientController } from '@/lib/ws-client-controller';

export type ConnectionStatus = WsConnectionState | 'error';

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
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controllerRef = useRef<WsClientController>(
    new WsClientController({
      reconnectDelayMs: reconnectDelay,
      maxReconnectAttempts,
    })
  );

  // Keep latest callbacks in refs so unstable caller identities never tear down sockets
  const onMessageRef = useRef(onMessage);
  const onStatusChangeRef = useRef(onStatusChange);

  useEffect(() => {
    onMessageRef.current = onMessage;
  }, [onMessage]);

  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  const updateStatus = useCallback((newStatus: ConnectionStatus) => {
    setStatus(newStatus);
    onStatusChangeRef.current?.(newStatus);
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimeoutRef.current !== null) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
  }, []);

  const detachAndCloseSocket = useCallback((ws: WebSocket | null, code?: number, reason?: string) => {
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(code, reason);
      }
    } catch {
      // Ignore close errors on already-closed sockets
    }
  }, []);

  const connectInternal = useCallback(
    (isReconnectTick = false) => {
      clearReconnectTimer();

      const validatedUrl = validateWsUrl(url);
      if (!validatedUrl.ok) {
        setLastError(validatedUrl.error);
        updateStatus('error');
        return;
      }

      const controller = controllerRef.current;
      const started = controller.beginConnect(isReconnectTick);
      if (!started) {
        return;
      }

      const { generation } = started;

      // Close any lingering prior socket cleanly without letting its onclose clobber state
      if (wsRef.current) {
        detachAndCloseSocket(wsRef.current, 1000, 'Replacing socket');
        wsRef.current = null;
      }

      const wsUrl = new URL(validatedUrl.value.toString());
      if (token) {
        wsUrl.searchParams.set('token', token);
      }

      console.log('[WS] Connecting to', maskSensitiveUrl(wsUrl), `(gen=${generation})`);
      updateStatus(started.state);

      const ws = new WebSocket(wsUrl.toString());
      wsRef.current = ws;

      ws.onopen = () => {
        if (!controller.onSocketOpen(generation)) {
          detachAndCloseSocket(ws, 1000, 'Stale socket');
          return;
        }
        updateStatus(controller.connectionState);
        setLastError(null);
      };

      ws.onmessage = (event) => {
        if (controller.generation !== generation) {
          return;
        }
        if (typeof event.data !== 'string') {
          return;
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(event.data);
        } catch {
          console.error('[WS] Received invalid JSON frame');
          return;
        }

        const validated = parseServerMessage(parsedJson);
        if (!validated.ok) {
          console.error('[WS] Rejected invalid server frame:', validated.error);
          return;
        }

        const message = validated.value;
        if (message.type === 'connected') {
          const { accepted, toFlush } = controller.onServerConnected(generation);
          if (!accepted) return;
          updateStatus(controller.connectionState);
          setLastError(null);
          for (const queuedMsg of toFlush) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify(queuedMsg));
            }
          }
        } else if (message.type === 'ack') {
          controller.onServerAck(generation, message.idempotencyKey);
        } else if (message.type === 'error') {
          if (message.idempotencyKey) {
            controller.onServerError(generation, message.idempotencyKey);
          }
          if (message.code === 'AUTH_REQUIRED') {
            controller.onAuthFailed(generation);
            updateStatus('error');
            setLastError('Authentication required');
          }
        }

        onMessageRef.current?.(message);
      };

      ws.onerror = () => {
        if (controller.generation !== generation) {
          return;
        }
        setLastError('Connection error');
        updateStatus('error');
      };

      ws.onclose = (event) => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }

        const outcome = controller.onSocketClose(generation, event.code);
        if (!outcome.accepted) {
          return;
        }

        if (outcome.authFailed) {
          updateStatus('error');
          setLastError('Authentication required');
          return;
        }

        updateStatus(outcome.state);

        if (outcome.shouldReconnect) {
          reconnectTimeoutRef.current = setTimeout(() => {
            reconnectTimeoutRef.current = null;
            connectInternal(true);
          }, outcome.delayMs);
        } else {
          setLastError('Max reconnection attempts reached');
        }
      };
    },
    [url, token, clearReconnectTimer, detachAndCloseSocket, updateStatus]
  );

  const connect = useCallback(() => {
    connectInternal(false);
  }, [connectInternal]);

  const disconnect = useCallback(() => {
    clearReconnectTimer();
    controllerRef.current.disconnect(true);
    if (wsRef.current) {
      detachAndCloseSocket(wsRef.current, 1000, 'User disconnect');
      wsRef.current = null;
    }
    updateStatus('disconnected');
  }, [clearReconnectTimer, detachAndCloseSocket, updateStatus]);

  const send = useCallback((message: ClientMessage): boolean => {
    const decision = controllerRef.current.enqueueOrSend(message);
    if (decision.action === 'send-now') {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify(decision.message));
        return true;
      }
      return false;
    }
    if (decision.action === 'dropped-full') {
      setLastError('Outgoing message queue is full');
      return false;
    }
    return true;
  }, []);

  // Re-initialize controller & connect when connection parameters change
  useEffect(() => {
    controllerRef.current.disconnect(true);
    clearReconnectTimer();
    if (wsRef.current) {
      detachAndCloseSocket(wsRef.current, 1000, 'Reconfiguring connection');
      wsRef.current = null;
    }

    controllerRef.current = new WsClientController({
      reconnectDelayMs: reconnectDelay,
      maxReconnectAttempts,
    });

    if (!token) {
      updateStatus('disconnected');
      return;
    }

    connectInternal(false);

    return () => {
      clearReconnectTimer();
      controllerRef.current.disconnect(true);
      if (wsRef.current) {
        detachAndCloseSocket(wsRef.current, 1000, 'Component unmount');
        wsRef.current = null;
      }
    };
  }, [token, url, reconnectDelay, maxReconnectAttempts, connectInternal, clearReconnectTimer, detachAndCloseSocket, updateStatus]);

  return {
    status,
    lastError,
    send,
    connect,
    disconnect,
    isConnected: status === 'connected',
  };
}
