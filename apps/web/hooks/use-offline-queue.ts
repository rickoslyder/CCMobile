'use client';

import { useEffect, useRef, useCallback, useState } from 'react';
import { openDB, type IDBPDatabase, type DBSchema } from 'idb';
import type { ClientMessage } from '@claude-code-mobile/shared';

interface OfflineQueueDB extends DBSchema {
  pendingMessages: {
    key: string;
    value: {
      id: string;
      message: ClientMessage;
      timestamp: number;
      attempts: number;
      status: 'pending' | 'sending' | 'failed';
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

export function useOfflineQueue() {
  const dbRef = useRef<IDBPDatabase<OfflineQueueDB> | null>(null);
  const [isOnline, setIsOnline] = useState(
    typeof window !== 'undefined' ? navigator.onLine : true
  );
  const [pendingCount, setPendingCount] = useState(0);
  const [isSyncing, setIsSyncing] = useState(false);

  // Initialize IndexedDB
  useEffect(() => {
    const initDB = async () => {
      try {
        const db = await openDB<OfflineQueueDB>(DB_NAME, DB_VERSION, {
          upgrade(db) {
            // Pending messages store
            if (!db.objectStoreNames.contains('pendingMessages')) {
              const store = db.createObjectStore('pendingMessages', { keyPath: 'id' });
              store.createIndex('by-timestamp', 'timestamp');
            }

            // Cached sessions store
            if (!db.objectStoreNames.contains('cachedSessions')) {
              db.createObjectStore('cachedSessions', { keyPath: 'sessionId' });
            }

            // Settings store
            if (!db.objectStoreNames.contains('settings')) {
              db.createObjectStore('settings');
            }
          },
        });

        dbRef.current = db;
        await updatePendingCount();
      } catch (error) {
        console.error('[OfflineQueue] Failed to initialize DB:', error);
      }
    };

    initDB();

    return () => {
      dbRef.current?.close();
    };
  }, []);

  // Listen for online/offline events
  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      // Trigger sync when coming back online
      syncPendingMessages();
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
  }, []);

  // Update pending count
  const updatePendingCount = async () => {
    if (!dbRef.current) return;

    try {
      const count = await dbRef.current.count('pendingMessages');
      setPendingCount(count);
    } catch (error) {
      console.error('[OfflineQueue] Failed to count pending:', error);
    }
  };

  // Enqueue a message for later sending
  const enqueueMessage = useCallback(async (message: ClientMessage): Promise<string> => {
    if (!dbRef.current) {
      throw new Error('Database not initialized');
    }

    const id = crypto.randomUUID();
    const entry = {
      id,
      message,
      timestamp: Date.now(),
      attempts: 0,
      status: 'pending' as const,
    };

    await dbRef.current.add('pendingMessages', entry);
    await updatePendingCount();

    console.log('[OfflineQueue] Enqueued message:', id);
    return id;
  }, []);

  // Get all pending messages
  const getPendingMessages = useCallback(async () => {
    if (!dbRef.current) return [];

    const messages = await dbRef.current.getAllFromIndex(
      'pendingMessages',
      'by-timestamp'
    );

    return messages.filter((m) => m.status === 'pending');
  }, []);

  // Mark a message as sent and remove it
  const markAsSent = useCallback(async (id: string) => {
    if (!dbRef.current) return;

    await dbRef.current.delete('pendingMessages', id);
    await updatePendingCount();

    console.log('[OfflineQueue] Marked as sent:', id);
  }, []);

  // Mark a message as failed
  const markAsFailed = useCallback(async (id: string) => {
    if (!dbRef.current) return;

    const entry = await dbRef.current.get('pendingMessages', id);
    if (entry) {
      entry.status = 'failed';
      entry.attempts += 1;
      await dbRef.current.put('pendingMessages', entry);
    }

    console.log('[OfflineQueue] Marked as failed:', id);
  }, []);

  // Sync pending messages
  const syncPendingMessages = useCallback(async (
    sendFn?: (message: ClientMessage) => Promise<boolean>
  ) => {
    if (!dbRef.current || !sendFn || isSyncing) return;

    setIsSyncing(true);
    console.log('[OfflineQueue] Starting sync...');

    try {
      const pending = await getPendingMessages();

      for (const entry of pending) {
        try {
          // Update status to sending
          entry.status = 'sending';
          await dbRef.current.put('pendingMessages', entry);

          // Try to send
          const success = await sendFn(entry.message);

          if (success) {
            await markAsSent(entry.id);
          } else {
            await markAsFailed(entry.id);
          }
        } catch (error) {
          console.error('[OfflineQueue] Failed to sync message:', error);
          await markAsFailed(entry.id);
        }
      }
    } finally {
      setIsSyncing(false);
      await updatePendingCount();
      console.log('[OfflineQueue] Sync complete');
    }
  }, [getPendingMessages, markAsSent, markAsFailed, isSyncing]);

  // Cache session messages
  const cacheSession = useCallback(async (
    sessionId: string,
    messages: Array<{ id: string; role: 'user' | 'assistant' | 'system'; content: string; timestamp: Date }>
  ) => {
    if (!dbRef.current) return;

    await dbRef.current.put('cachedSessions', {
      sessionId,
      messages: messages.map((m) => ({
        ...m,
        timestamp: m.timestamp.getTime(),
      })),
      updatedAt: Date.now(),
    });
  }, []);

  // Get cached session
  const getCachedSession = useCallback(async (sessionId: string) => {
    if (!dbRef.current) return null;

    const cached = await dbRef.current.get('cachedSessions', sessionId);
    if (!cached) return null;

    return {
      ...cached,
      messages: cached.messages.map((m) => ({
        ...m,
        timestamp: new Date(m.timestamp),
      })),
    };
  }, []);

  // Clear all offline data
  const clearAll = useCallback(async () => {
    if (!dbRef.current) return;

    await dbRef.current.clear('pendingMessages');
    await dbRef.current.clear('cachedSessions');
    await updatePendingCount();

    console.log('[OfflineQueue] Cleared all data');
  }, []);

  // Register background sync
  const registerBackgroundSync = useCallback(async () => {
    if ('serviceWorker' in navigator && 'sync' in (window as unknown as { SyncManager?: unknown })) {
      try {
        const registration = await navigator.serviceWorker.ready;
        await (registration as unknown as { sync: { register: (tag: string) => Promise<void> } }).sync.register('sync-messages');
        console.log('[OfflineQueue] Background sync registered');
      } catch (error) {
        console.error('[OfflineQueue] Failed to register background sync:', error);
      }
    }
  }, []);

  return {
    isOnline,
    pendingCount,
    isSyncing,
    enqueueMessage,
    getPendingMessages,
    syncPendingMessages,
    cacheSession,
    getCachedSession,
    clearAll,
    registerBackgroundSync,
  };
}
