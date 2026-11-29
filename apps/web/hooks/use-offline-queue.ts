'use client';

import { useEffect, useRef, useCallback, useState } from 'react';
import { openDB, type IDBPDatabase, type DBSchema } from 'idb';
import type { ClientMessage, QueueItemState } from '@claude-code-mobile/shared';
import {
  OfflineQueueEngine,
  type OfflineQueueStoreAdapter,
  type StoredQueueEntry,
} from '@/lib/offline-queue-core';

interface OfflineQueueDB extends DBSchema {
  pendingMessages: {
    key: string;
    value: {
      id: string;
      idempotencyKey?: string;
      message: ClientMessage;
      timestamp: number;
      attempts: number;
      status: QueueItemState | 'pending';
    };
    indexes: { 'by-timestamp': number };
  };
  cachedSessions: {
    key: string;
    value: {
      sessionId: string;
      messages: Array<{
        id: string;
        role: 'user' | 'assistant' | 'system';
        content: string;
        timestamp: number;
      }>;
      updatedAt: number;
    };
  };
  settings: {
    key: string;
    value: unknown;
  };
}

const DB_NAME = 'claude-code-mobile';
const DB_VERSION = 1;

function normalizeLegacyEntry(
  raw: OfflineQueueDB['pendingMessages']['value']
): StoredQueueEntry {
  const status: QueueItemState = raw.status === 'pending' ? 'queued' : raw.status;
  return {
    id: raw.id,
    idempotencyKey: raw.idempotencyKey || raw.id,
    message: raw.message,
    timestamp: raw.timestamp,
    attempts: raw.attempts,
    status,
  };
}

function createIdbAdapter(db: IDBPDatabase<OfflineQueueDB>): OfflineQueueStoreAdapter {
  return {
    async add(entry) {
      await db.add('pendingMessages', entry);
    },
    async put(entry) {
      await db.put('pendingMessages', entry);
    },
    async get(id) {
      const item = await db.get('pendingMessages', id);
      return item ? normalizeLegacyEntry(item) : undefined;
    },
    async delete(id) {
      await db.delete('pendingMessages', id);
    },
    async getAllOrdered() {
      const items = await db.getAllFromIndex('pendingMessages', 'by-timestamp');
      return items.map(normalizeLegacyEntry);
    },
    async count() {
      return db.count('pendingMessages');
    },
    async clear() {
      await db.clear('pendingMessages');
    },
  };
}

export function useOfflineQueue(defaultSendFn?: (message: ClientMessage) => Promise<boolean>) {
  const dbRef = useRef<IDBPDatabase<OfflineQueueDB> | null>(null);
  const engineRef = useRef<OfflineQueueEngine | null>(null);
  const mountedRef = useRef(true);
  const sendFnRef = useRef(defaultSendFn);

  const [isOnline, setIsOnline] = useState(
    typeof window !== 'undefined' ? navigator.onLine : true
  );
  const [pendingCount, setPendingCount] = useState(0);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastStorageError, setLastStorageError] = useState<string | null>(null);

  useEffect(() => {
    sendFnRef.current = defaultSendFn;
  }, [defaultSendFn]);

  const updatePendingCount = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine) return;
    try {
      const count = await engine.count();
      if (mountedRef.current) {
        setPendingCount(count);
      }
    } catch (error) {
      console.error('[OfflineQueue] Failed to count pending:', error);
    }
  }, []);

  const syncPendingMessages = useCallback(
    async (sendFn?: (message: ClientMessage) => Promise<boolean>) => {
      const engine = engineRef.current;
      const effectiveSend = sendFn ?? sendFnRef.current;
      if (!engine || !effectiveSend) return;

      if (mountedRef.current) setIsSyncing(true);
      try {
        await engine.sync(effectiveSend);
      } catch (error) {
        console.error('[OfflineQueue] Sync failed:', error);
        if (mountedRef.current) {
          setLastStorageError(error instanceof Error ? error.message : 'Offline queue sync failed');
        }
      } finally {
        if (mountedRef.current) setIsSyncing(false);
        await updatePendingCount();
      }
    },
    [updatePendingCount]
  );

  // Initialize IndexedDB & recover any stranded in-flight entries
  useEffect(() => {
    mountedRef.current = true;
    let active = true;

    const initDB = async () => {
      try {
        const db = await openDB<OfflineQueueDB>(DB_NAME, DB_VERSION, {
          upgrade(upgradeDb) {
            if (!upgradeDb.objectStoreNames.contains('pendingMessages')) {
              const store = upgradeDb.createObjectStore('pendingMessages', { keyPath: 'id' });
              store.createIndex('by-timestamp', 'timestamp');
            }
            if (!upgradeDb.objectStoreNames.contains('cachedSessions')) {
              upgradeDb.createObjectStore('cachedSessions', { keyPath: 'sessionId' });
            }
            if (!upgradeDb.objectStoreNames.contains('settings')) {
              upgradeDb.createObjectStore('settings');
            }
          },
        });

        if (!active) {
          db.close();
          return;
        }

        const engine = new OfflineQueueEngine(createIdbAdapter(db));
        await engine.recoverInFlight();
        if (!active) {
          db.close();
          return;
        }

        dbRef.current = db;
        engineRef.current = engine;
        await updatePendingCount();
      } catch (error) {
        console.error('[OfflineQueue] Failed to initialize DB:', error);
        if (mountedRef.current) {
          setLastStorageError(error instanceof Error ? error.message : 'Failed to initialize storage');
        }
      }
    };

    void initDB();

    return () => {
      active = false;
      mountedRef.current = false;
      dbRef.current?.close();
      dbRef.current = null;
      engineRef.current = null;
    };
  }, [updatePendingCount]);

  // Listen for online/offline events using current syncPendingMessages & sendFnRef
  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      void syncPendingMessages();
    };

    const handleOffline = () => {
      setIsOnline(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [syncPendingMessages]);

  const enqueueMessage = useCallback(
    async (message: ClientMessage): Promise<string | null> => {
      const engine = engineRef.current;
      if (!engine) {
        return null;
      }
      try {
        const id = await engine.enqueue(message);
        await updatePendingCount();
        return id;
      } catch (error) {
        console.error('[OfflineQueue] Failed to enqueue message:', error);
        if (mountedRef.current) {
          setLastStorageError(error instanceof Error ? error.message : 'Failed to enqueue message');
        }
        return null;
      }
    },
    [updatePendingCount]
  );

  const getPendingMessages = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine) return [];
    try {
      return await engine.getQueuedMessages();
    } catch (error) {
      console.error('[OfflineQueue] Failed to read pending messages:', error);
      return [];
    }
  }, []);

  const dismissFailedMessages = useCallback(
    async (id?: string): Promise<number> => {
      const engine = engineRef.current;
      if (!engine) return 0;
      try {
        const removed = await engine.dismissFailed(id);
        await updatePendingCount();
        return removed;
      } catch (error) {
        console.error('[OfflineQueue] Failed to dismiss failed messages:', error);
        return 0;
      }
    },
    [updatePendingCount]
  );

  const cacheSession = useCallback(
    async (
      sessionId: string,
      messages: Array<{
        id: string;
        role: 'user' | 'assistant' | 'system';
        content: string;
        timestamp: Date;
      }>
    ) => {
      if (!dbRef.current) return;

      try {
        await dbRef.current.put('cachedSessions', {
          sessionId,
          messages: messages.map((m) => ({
            ...m,
            timestamp: m.timestamp.getTime(),
          })),
          updatedAt: Date.now(),
        });
      } catch (error) {
        console.error('[OfflineQueue] Failed to cache session:', error);
        if (mountedRef.current) {
          setLastStorageError(error instanceof Error ? error.message : 'Failed to cache session');
        }
      }
    },
    []
  );

  const getCachedSession = useCallback(async (sessionId: string) => {
    if (!dbRef.current) return null;

    try {
      const cached = await dbRef.current.get('cachedSessions', sessionId);
      if (!cached) return null;

      return {
        ...cached,
        messages: cached.messages.map((m) => ({
          ...m,
          timestamp: new Date(m.timestamp),
        })),
      };
    } catch (error) {
      console.error('[OfflineQueue] Failed to read cached session:', error);
      return null;
    }
  }, []);

  const clearAll = useCallback(async () => {
    if (!dbRef.current) return;

    try {
      await dbRef.current.clear('pendingMessages');
      await dbRef.current.clear('cachedSessions');
      await updatePendingCount();
    } catch (error) {
      console.error('[OfflineQueue] Failed to clear storage:', error);
      if (mountedRef.current) {
        setLastStorageError(error instanceof Error ? error.message : 'Failed to clear storage');
      }
    }
  }, [updatePendingCount]);

  const registerBackgroundSync = useCallback(async () => {
    if ('serviceWorker' in navigator && 'SyncManager' in window) {
      try {
        const registration = await navigator.serviceWorker.ready;
        if (
          'sync' in registration &&
          typeof registration.sync === 'object' &&
          registration.sync !== null &&
          'register' in registration.sync &&
          typeof registration.sync.register === 'function'
        ) {
          await registration.sync.register('sync-messages');
        }
      } catch (error) {
        console.error('[OfflineQueue] Failed to register background sync:', error);
      }
    }
  }, []);

  return {
    isOnline,
    pendingCount,
    isSyncing,
    lastStorageError,
    enqueueMessage,
    getPendingMessages,
    dismissFailedMessages,
    syncPendingMessages,
    cacheSession,
    getCachedSession,
    clearAll,
    registerBackgroundSync,
  };
}
