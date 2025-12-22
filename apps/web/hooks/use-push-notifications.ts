'use client';

import { useState, useCallback, useEffect } from 'react';

interface PushSubscriptionState {
  isSupported: boolean;
  isSubscribed: boolean;
  permission: NotificationPermission | 'default';
  subscription: PushSubscription | null;
}

const VAPID_PUBLIC_KEY = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || '';

export function usePushNotifications() {
  const [state, setState] = useState<PushSubscriptionState>({
    isSupported: false,
    isSubscribed: false,
    permission: 'default',
    subscription: null,
  });
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Check support and current state on mount
  useEffect(() => {
    const checkSupport = async () => {
      const isSupported =
        'serviceWorker' in navigator &&
        'PushManager' in window &&
        'Notification' in window;

      if (!isSupported) {
        setState((s) => ({ ...s, isSupported: false }));
        return;
      }

      const permission = Notification.permission;

      // Check if already subscribed
      try {
        const registration = await navigator.serviceWorker.ready;
        const subscription = await registration.pushManager.getSubscription();

        setState({
          isSupported: true,
          isSubscribed: !!subscription,
          permission,
          subscription,
        });
      } catch (err) {
        console.error('[Push] Error checking subscription:', err);
        setState((s) => ({
          ...s,
          isSupported: true,
          permission,
        }));
      }
    };

    checkSupport();
  }, []);

  // Convert VAPID key to Uint8Array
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

  // Request permission and subscribe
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
      // Request permission
      const permission = await Notification.requestPermission();

      if (permission !== 'granted') {
        setState((s) => ({ ...s, permission }));
        setError('Notification permission denied');
        return null;
      }

      // Get service worker registration
      const registration = await navigator.serviceWorker.ready;

      // Subscribe to push
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
      });

      // Send subscription to server
      const response = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(subscription.toJSON()),
      });

      if (!response.ok) {
        throw new Error('Failed to register subscription on server');
      }

      setState({
        isSupported: true,
        isSubscribed: true,
        permission: 'granted',
        subscription,
      });

      console.log('[Push] Subscribed successfully');
      return subscription;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to subscribe';
      setError(message);
      console.error('[Push] Subscription error:', err);
      return null;
    } finally {
      setIsLoading(false);
    }
  }, [state.isSupported, urlBase64ToUint8Array]);

  // Unsubscribe
  const unsubscribe = useCallback(async () => {
    if (!state.subscription) return;

    setIsLoading(true);
    setError(null);

    try {
      // Unsubscribe from push manager
      await state.subscription.unsubscribe();

      // Notify server
      await fetch('/api/push/unsubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: state.subscription.endpoint }),
      });

      setState((s) => ({
        ...s,
        isSubscribed: false,
        subscription: null,
      }));

      console.log('[Push] Unsubscribed successfully');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to unsubscribe';
      setError(message);
      console.error('[Push] Unsubscribe error:', err);
    } finally {
      setIsLoading(false);
    }
  }, [state.subscription]);

  // Show a local notification (for testing)
  const showLocalNotification = useCallback(async (
    title: string,
    options?: NotificationOptions
  ) => {
    if (state.permission !== 'granted') {
      console.warn('[Push] Cannot show notification: permission not granted');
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
  }, [state.permission]);

  return {
    ...state,
    isLoading,
    error,
    subscribe,
    unsubscribe,
    showLocalNotification,
  };
}
