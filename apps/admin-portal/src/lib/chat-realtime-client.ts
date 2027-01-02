'use client';

import {
  getAdminSession,
  getBffBaseUrl,
  latchSameOriginBffProxyForBrowser,
  resetSameOriginBffProxyLatch,
  subscribeAdminSession,
} from './api-client';

export type ChatRealtimeConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting';

export type ChatRealtimeEventHandler = (payload: Record<string, unknown>) => void;

export interface ChatRealtimeClientOptions {
  namespace?: string;
  onStateChange?: (state: ChatRealtimeConnectionState) => void;
  onConnect?: () => void;
  onDisconnect?: (reason: string) => void;
}

/**
 * Lightweight, zero-dependency Socket.IO v4 (Engine.IO v4) WebSocket client
 * targeting BFF `/realtime` namespace. Keeps `@atelier/admin-portal` free of
 * extra lockfile dependencies while supporting full room subscription, typing,
 * handover events, ping/pong keepalive, and exponential-backoff reconnect.
 */
function isLocalRealtimeHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '0.0.0.0'
  );
}

function pointsToLocalRealtimeHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return isLocalRealtimeHost(parsed.hostname);
  } catch {
    return /^(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i.test(
      rawUrl,
    );
  }
}

function pointsToLocalPort4000(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return isLocalRealtimeHost(parsed.hostname) && parsed.port === '4000';
  } catch {
    return /^(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):4000(?:\/|$)/i.test(
      rawUrl,
    );
  }
}

export function resolveAdminRealtimeSocketUrl(): string {
  const explicitRaw = process.env.NEXT_PUBLIC_REALTIME_URL?.trim().replace(
    /\/+$/,
    '',
  );
  const hasWindow = typeof window !== 'undefined' && Boolean(window.location);
  const browserHostname = hasWindow ? window.location.hostname || '' : '';
  const isRemoteBrowser = hasWindow && !isLocalRealtimeHost(browserHostname);
  const bffBase = getBffBaseUrl();
  const ignoreLocalExplicit = hasWindow && (!bffBase || isRemoteBrowser);

  const explicit =
    explicitRaw && !(ignoreLocalExplicit && pointsToLocalRealtimeHost(explicitRaw))
      ? explicitRaw
      : '';

  const httpBase = explicit || bffBase;
  if (!httpBase) {
    if (hasWindow && window.location.host) {
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProto}//${window.location.host}/socket.io/?EIO=4&transport=websocket`;
    }
    return 'ws://localhost:4000/socket.io/?EIO=4&transport=websocket';
  }

  const wsBase = httpBase.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  return `${wsBase}/socket.io/?EIO=4&transport=websocket`;
}

export class AdminChatRealtimeClient {
  private readonly namespace: string;
  private readonly onStateChange?: (state: ChatRealtimeConnectionState) => void;
  private readonly onConnect?: () => void;
  private readonly onDisconnect?: (reason: string) => void;

  private ws: WebSocket | null = null;
  private disposed = false;
  private connected = false;
  private lastAuthToken = '';
  private unsubscribeSession: (() => void) | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: number | null = null;
  private readonly listeners = new Map<string, Set<ChatRealtimeEventHandler>>();
  private readonly pendingEmits: Array<{ event: string; payload: Record<string, unknown> }> = [];

  constructor(options: ChatRealtimeClientOptions = {}) {
    this.namespace = options.namespace || '/realtime';
    this.onStateChange = options.onStateChange;
    this.onConnect = options.onConnect;
    this.onDisconnect = options.onDisconnect;
  }

  public connect(): void {
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') {
      return;
    }
    this.disposed = false;
    if (!this.unsubscribeSession) {
      this.unsubscribeSession = subscribeAdminSession((session) => {
        if (this.disposed) return;
        const nextToken = session?.accessToken?.trim() || '';
        if (nextToken === this.lastAuthToken) return;
        if (this.reconnectTimer !== null) {
          window.clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this.openSocket(this.connected);
      });
    }
    this.openSocket(false);
  }

  public disconnect(): void {
    this.disposed = true;
    this.connected = false;
    this.lastAuthToken = '';
    this.unsubscribeSession?.();
    this.unsubscribeSession = null;
    this.pendingEmits.length = 0;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(`41${this.namespace},`);
        }
        this.ws.close(1000, 'client_disconnect');
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
    this.onStateChange?.('disconnected');
  }

  public on(event: string, handler: ChatRealtimeEventHandler): () => void {
    let bucket = this.listeners.get(event);
    if (!bucket) {
      bucket = new Set<ChatRealtimeEventHandler>();
      this.listeners.set(event, bucket);
    }
    bucket.add(handler);
    return () => {
      bucket?.delete(handler);
      if (bucket && bucket.size === 0) {
        this.listeners.delete(event);
      }
    };
  }

  public emit(event: string, payload: Record<string, unknown> = {}): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.connected) {
      if (!this.disposed && this.pendingEmits.length < 25) {
        this.pendingEmits.push({ event, payload });
      }
      return false;
    }
    try {
      const frame = `42${this.namespace},${JSON.stringify([event, payload])}`;
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public resolveSocketUrl(): string {
    return resolveAdminRealtimeSocketUrl();
  }

  private openSocket(isReconnect: boolean): void {
    if (this.disposed) return;

    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore stale socket close error
      }
      this.ws = null;
    }

    this.connected = false;
    this.onStateChange?.(isReconnect ? 'reconnecting' : 'connecting');

    const targetUrl = this.resolveSocketUrl();
    let everConnected = false;
    let ws: WebSocket;
    try {
      ws = new WebSocket(targetUrl);
    } catch {
      if (!this.disposed && pointsToLocalPort4000(targetUrl)) {
        latchSameOriginBffProxyForBrowser();
      }
      this.scheduleReconnect('websocket_construct_failed');
      return;
    }

    this.ws = ws;

    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      this.handleRawFrame(event.data);
      if (this.connected) {
        everConnected = true;
      }
    };

    ws.onerror = () => {
      if (!this.disposed && !everConnected && !this.connected) {
        if (pointsToLocalPort4000(targetUrl)) {
          latchSameOriginBffProxyForBrowser();
        } else if (pointsToLocalRealtimeHost(targetUrl)) {
          resetSameOriginBffProxyLatch();
        }
      }
      // onclose will trigger backoff reconnect
    };

    ws.onclose = () => {
      const wasConnected = this.connected;
      if (!this.disposed && !everConnected && !wasConnected) {
        if (pointsToLocalPort4000(targetUrl)) {
          latchSameOriginBffProxyForBrowser();
        } else if (pointsToLocalRealtimeHost(targetUrl)) {
          resetSameOriginBffProxyLatch();
        }
      }
      this.connected = false;
      if (this.ws === ws) {
        this.ws = null;
      }
      if (wasConnected) {
        this.onDisconnect?.('transport_closed');
      }
      if (!this.disposed) {
        this.scheduleReconnect('transport_closed');
      }
    };
  }

  private handleRawFrame(raw: string): void {
    if (!raw) return;

    // Engine.IO OPEN ("0{...}") -> send Socket.IO CONNECT to /realtime with Bearer JWT
    if (raw.startsWith('0')) {
      const token = getAdminSession()?.accessToken?.trim() || '';
      this.lastAuthToken = token;
      const authSuffix = token ? `,${JSON.stringify({ token })}` : '';
      try {
        this.ws?.send(`40${this.namespace}${authSuffix}`);
      } catch {
        // Ignore write race
      }
      return;
    }

    // Engine.IO PING ("2") -> reply PONG ("3")
    if (raw === '2') {
      try {
        this.ws?.send('3');
      } catch {
        // Ignore write race
      }
      return;
    }

    // Engine.IO CLOSE ("1")
    if (raw === '1') {
      this.ws?.close();
      return;
    }

    // Socket.IO CONNECT ACK ("40/realtime,{...}")
    if (raw.startsWith(`40${this.namespace}`)) {
      this.connected = true;
      this.reconnectAttempts = 0;
      this.onStateChange?.('connected');
      this.onConnect?.();
      this.flushPendingEmits();
      return;
    }

    // Socket.IO CONNECT ERROR ("44/realtime,{...}")
    if (raw.startsWith(`44${this.namespace}`) || raw.startsWith('44')) {
      this.connected = false;
      this.onDisconnect?.('connect_error');
      return;
    }

    // Socket.IO EVENT ("42/realtime,["event", payload]" or "42/realtime,12[...]")
    if (raw.startsWith('42')) {
      let rest = raw.slice(2);
      if (rest.startsWith('/')) {
        const commaIdx = rest.indexOf(',');
        if (commaIdx < 0) return;
        const nsp = rest.slice(0, commaIdx);
        if (nsp !== this.namespace) return;
        rest = rest.slice(commaIdx + 1);
      }

      const bracketIdx = rest.indexOf('[');
      if (bracketIdx < 0) return;
      const jsonPart = rest.slice(bracketIdx);

      try {
        const parsed = JSON.parse(jsonPart) as unknown;
        if (!Array.isArray(parsed) || typeof parsed[0] !== 'string') return;
        const eventName = parsed[0];
        const firstArg = parsed[1];
        const payload: Record<string, unknown> =
          firstArg && typeof firstArg === 'object' && !Array.isArray(firstArg)
            ? (firstArg as Record<string, unknown>)
            : { value: firstArg };
        this.dispatch(eventName, payload);
      } catch {
        // Ignore malformed frame
      }
    }
  }

  private flushPendingEmits(): void {
    if (!this.connected || this.pendingEmits.length === 0) return;
    const queued = this.pendingEmits.splice(0, this.pendingEmits.length);
    for (const item of queued) {
      this.emit(item.event, item.payload);
    }
  }

  private dispatch(event: string, payload: Record<string, unknown>): void {
    const handlers = this.listeners.get(event);
    if (!handlers || handlers.size === 0) return;
    for (const handler of handlers) {
      try {
        handler(payload);
      } catch {
        // Keep other listeners isolated
      }
    }
  }

  private scheduleReconnect(_reason: string): void {
    if (this.disposed || this.reconnectTimer !== null) return;
    this.reconnectAttempts += 1;
    const delayMs =
      this.reconnectAttempts <= 2
        ? 350 * this.reconnectAttempts
        : Math.min(15_000, 1_200 * Math.pow(1.75, Math.min(this.reconnectAttempts - 2, 5)));
    this.onStateChange?.('reconnecting');
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed) {
        this.openSocket(true);
      }
    }, delayMs);
  }
}
