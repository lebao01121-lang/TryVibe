import {
  AUTH_PERMISSIONS_UPDATED_EVENT,
  type AuthPermissionsUpdatedEventPayload,
} from '@atelier/contracts';
import {
  io,
  type ManagerOptions,
  type Socket,
  type SocketOptions,
} from 'socket.io-client';
import {
  getBffBaseUrl,
  getStoredSession,
  handleStorefrontPermissionsUpdatedEvent,
} from './api-client';
import { getOrCreateGuestSessionId } from './guest-session';

export type StorefrontSocketOptions = Partial<
  ManagerOptions & SocketOptions
> & {
  namespace?: string;
};

export function resolveStorefrontRealtimeUrl(namespace = '/realtime'): string {
  const ns = namespace.startsWith('/') ? namespace : `/${namespace}`;
  const explicit = process.env.NEXT_PUBLIC_REALTIME_URL?.trim();
  if (explicit) return `${explicit.replace(/\/+$/, '')}${ns}`;
  if (
    typeof window !== 'undefined' &&
    window.location.port === '3000' &&
    (window.location.hostname === '127.0.0.1' ||
      window.location.hostname === 'localhost')
  ) {
    return `${window.location.protocol}//${window.location.hostname}:4000${ns}`;
  }
  return `${getBffBaseUrl()}${ns}`;
}

export function createStorefrontSocket(
  options: StorefrontSocketOptions = {},
): Socket {
  const { namespace = '/realtime', auth: callerAuth, ...rest } = options;
  const ns = namespace.startsWith('/') ? namespace : `/${namespace}`;
  const socket = io(resolveStorefrontRealtimeUrl(ns), {
    path: '/socket.io/',
    transports: ['websocket', 'polling'],
    withCredentials: true,
    ...rest,
    auth: (cb) => {
      const merge = (extra?: Record<string, unknown>) => {
        const token = getStoredSession()?.accessToken;
        return {
          guestSessionId: getOrCreateGuestSessionId(),
          ...extra,
          ...(token ? { token } : {}),
        };
      };
      if (typeof callerAuth === 'function') {
        callerAuth((extra) => cb(merge(extra as Record<string, unknown>)));
        return;
      }
      cb(merge(callerAuth as Record<string, unknown> | undefined));
    },
  });

  if (ns === '/realtime') {
    socket.on(
      AUTH_PERMISSIONS_UPDATED_EVENT,
      (payload: AuthPermissionsUpdatedEventPayload) => {
        void handleStorefrontPermissionsUpdatedEvent(payload);
      },
    );
  }

  return socket;
}
