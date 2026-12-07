'use client';

import { useState, useCallback, useEffect, useRef } from 'react';

interface PushSubscriptionState {
  isSupported: boolean;
  isSubscribed: boolean;
  permission: NotificationPermission | 'default';
  subscription: PushSubscription | null;
}

const VAPID_PUBLIC_KEY = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || '';
const TOKEN_STORAGE_KEY = 'ccm-api-token';

function buildAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (typeof window !== 'undefined') {
    const token = localStorage.getItem(TOKEN_STORAGE_KEY)?.trim();
    if (token) {
      headers.Authorization = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
    }
  }
  return headers;
}

export function usePushNotifications() {
  const [state, setState] = useState<PushSubscriptionState>({
    isSupported: false,
    isSubscribed: false,
    permission: 'default',
    subscription: null,
  });
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;

    const checkSupport = async () => {
      const isSupported =
        'serviceWorker' in navigator &&
        'PushManager' in window &&
        'Notification' in window;

      if (!isSupported) {
        if (!cancelled) setState((s) => ({ ...s, isSupported: false }));
        return;
      }

      const permission = Notification.permission;

      try {
        const registration = await navigator.serviceWorker.ready;
        const subscription = await registration.pushManager.getSubscription();
        if (cancelled) return;

        setState({
          isSupported: true,
          isSubscribed: !!subscription,
          permission,
          subscription,
        });
      } catch (err) {
        console.error('[Push] Error checking subscription:', err);
        if (!cancelled) {
          setState((s) => ({
            ...s,
            isSupported: true,
            permission,
          }));
        }
      }
    };

    void checkSupport();

    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, []);

  const urlBase64ToUint8Array = useCallback((base64String: string) => {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding)
      .replace(/-/g, '+')
      .replace(/_/g, '/');

    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);

    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i);
    }

    return outputArray;
  }, []);

  const subscribe = useCallback(async () => {
    if (!state.isSupported) {
      setError('Push notifications are not supported');
      return null;
    }

    if (!VAPID_PUBLIC_KEY) {
      setError('VAPID public key not configured');
      return null;
    }

    setIsLoading(true);
    setError(null);

    try {
      const permission = await Notification.requestPermission();
      if (!mountedRef.current) return null;

      if (permission !== 'granted') {
        setState((s) => ({ ...s, permission }));
        setError('Notification permission denied');
        return null;
      }

      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
      });

      const response = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: buildAuthHeaders(),
        body: JSON.stringify(subscription.toJSON()),
      });

      if (!response.ok) {
        await subscription.unsubscribe().catch(() => {});
        throw new Error('Failed to register subscription on server');
      }

      if (mountedRef.current) {
        setState({
          isSupported: true,
          isSubscribed: true,
          permission: 'granted',
          subscription,
        });
      }

      return subscription;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to subscribe';
      if (mountedRef.current) setError(message);
      console.error('[Push] Subscription error:', err);
      return null;
    } finally {
      if (mountedRef.current) setIsLoading(false);
    }
  }, [state.isSupported, urlBase64ToUint8Array]);

  const unsubscribe = useCallback(async () => {
    if (!state.subscription) return;

    setIsLoading(true);
    setError(null);

    try {
      const endpoint = state.subscription.endpoint;
      await state.subscription.unsubscribe();

      const response = await fetch('/api/push/unsubscribe', {
        method: 'POST',
        headers: buildAuthHeaders(),
        body: JSON.stringify({ endpoint }),
      });

      if (!response.ok) {
        throw new Error('Failed to unregister subscription on server');
      }

      if (mountedRef.current) {
        setState((s) => ({
          ...s,
          isSubscribed: false,
          subscription: null,
        }));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to unsubscribe';
      if (mountedRef.current) setError(message);
      console.error('[Push] Unsubscribe error:', err);
    } finally {
      if (mountedRef.current) setIsLoading(false);
    }
  }, [state.subscription]);

  const showLocalNotification = useCallback(
    async (title: string, options?: NotificationOptions) => {
      if (state.permission !== 'granted') {
        return;
      }

      try {
        const registration = await navigator.serviceWorker.ready;
        await registration.showNotification(title, {
          icon: '/icons/icon-192.png',
          badge: '/icons/badge-72.png',
          ...options,
        });
      } catch (err) {
        console.error('[Push] Failed to show notification:', err);
      }
    },
    [state.permission]
  );

  return {
    ...state,
    isLoading,
    error,
    subscribe,
    unsubscribe,
    showLocalNotification,
  };
}
