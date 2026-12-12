import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { io } from 'socket.io-client';
import { SOCKET_URL } from '@/config';
import { useNotify } from '@/context/NotifyContext';
import { useAuthStore } from '@/store/authStore';

/**
 * Listens for realtime events and refreshes the affected queries.
 * Events: order:locked, order:unlocked, order:updated, menu:updated, inventory:low-stock.
 */
export function useSocket() {
  const queryClient = useQueryClient();
  const notify = useNotify();
  const user = useAuthStore((s) => s.user);

  useEffect(() => {
    if (!user) return;

    const socket = io(SOCKET_URL || window.location.origin, { withCredentials: true });
    const refreshOrders = () => queryClient.invalidateQueries({ queryKey: ['orders'] });

    socket.on('order:locked', refreshOrders);
    socket.on('order:unlocked', refreshOrders);
    socket.on('order:updated', refreshOrders);
    socket.on('menu:updated', () => queryClient.invalidateQueries({ queryKey: ['menu'] }));
    socket.on('inventory:low-stock', (alert: {
      items: { item_name: string; unit: string; quantity: number; minimum_quantity: number }[];
    }) => {
      queryClient.invalidateQueries({ queryKey: ['inventory'] });
      queryClient.invalidateQueries({ queryKey: ['inventory', 'summary'] });
      const names = alert.items
        .slice(0, 3)
        .map((item) => `${item.item_name} (${item.quantity}/${item.minimum_quantity} ${item.unit})`)
        .join(', ');
      const extra = alert.items.length > 3 ? ` and ${alert.items.length - 3} more` : '';
      const message = `Low inventory: ${names}${extra}.`;
      notify(message, 'warning');
      if (
        document.visibilityState === 'hidden' &&
        'Notification' in window &&
        Notification.permission === 'granted'
      ) {
        new Notification('HAWT POS low stock', { body: message });
      }
    });
    socket.on('permissions:updated', () => {
      void useAuthStore.getState().bootstrap();
    });
    socket.on('session:revoked', () => {
      useAuthStore.getState().clear();
      queryClient.clear();
      notify('You were signed out because this account signed in on another device.', 'warning');
    });

    return () => {
      socket.disconnect();
    };
  }, [user, queryClient, notify]);
}
