import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createRedisClient, type AtelierRedisClient } from './redis-client';

function startMiniRespServer() {
  const store = new Map<string, { val: number; ttl: number }>();
  const commands: string[][] = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (buf.startsWith('*')) {
        const firstCrLf = buf.indexOf('\r\n');
        if (firstCrLf < 0) return;
        const argc = Number.parseInt(buf.slice(1, firstCrLf), 10);
        let cursor = firstCrLf + 2;
        const args: string[] = [];
        for (let i = 0; i < argc; i += 1) {
          if (buf[cursor] !== '$') return;
          const lenEnd = buf.indexOf('\r\n', cursor);
          if (lenEnd < 0) return;
          const byteLen = Number.parseInt(buf.slice(cursor + 1, lenEnd), 10);
          const valStart = lenEnd + 2;
          const valEnd = valStart + byteLen;
          if (Buffer.byteLength(buf.slice(valStart), 'utf8') < byteLen + 2) return;
          args.push(buf.slice(valStart, valEnd));
          cursor = valEnd + 2;
        }
        buf = buf.slice(cursor);
        commands.push(args);

        const cmd = (args[0] ?? '').toUpperCase();
        if (cmd === 'PING') {
          socket.write('+PONG\r\n');
        } else if (cmd === 'INFO') {
          socket.write('$20\r\nredis_version:7.2.0\r\n\r\n');
        } else if (cmd === 'SET') {
          const key = args[1] ?? '';
          const val = Number.parseInt(args[2] ?? '0', 10) || 0;
          const ttl = (args[3] ?? '').toUpperCase() === 'EX' ? Number.parseInt(args[4] ?? '-1', 10) : -1;
          store.set(key, { val, ttl });
          socket.write('+OK\r\n');
        } else if (cmd === 'TTL') {
          const entry = store.get(args[1] ?? '');
          socket.write(`:${entry ? entry.ttl : -2}\r\n`);
        } else if (cmd === 'EVAL') {
          const key = args[3] ?? '';
          const ttlArg = Number.parseInt(args[4] ?? '0', 10);
          const prev = store.get(key);
          const next = (prev?.val ?? 0) + 1;
          const prevTtl = prev ? prev.ttl : -2;
          const nextTtl = next === 1 || prevTtl < 0 ? ttlArg : prevTtl;
          store.set(key, { val: next, ttl: nextTtl });
          socket.write(`:${next}\r\n`);
        } else if (cmd === 'QUIT') {
          socket.write('+OK\r\n');
          socket.end();
        } else {
          socket.write('+OK\r\n');
        }
      }
    });
  });

  return {
    store,
    commands,
    async listen(): Promise<number> {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : 0;
    },
    async close(): Promise<void> {
      for (const s of sockets) {
        s.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('@atelier/db-client — createRedisClient atomic INCR+TTL & offline fail-fast', () => {
  const clients: AtelierRedisClient[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()?.quit();
    }
  });

  it('executes incr(key, ttlSeconds) via single-roundtrip atomic Lua EVAL and heals stuck TTL=-1 keys', async () => {
    const server = startMiniRespServer();
    const port = await server.listen();

    try {
      const redis = createRedisClient({ url: `redis://127.0.0.1:${port}` });
      clients.push(redis);

      expect(await redis.ping()).toBe(true);

      // 1) First increment initializes TTL atomically in a single EVAL roundtrip (no separate INCR + EXPIRE)
      const c1 = await redis.incr('rl:login:127.0.0.1', 60);
      const c2 = await redis.incr('rl:login:127.0.0.1', 60);
      expect(c1).toBe(1);
      expect(c2).toBe(2);
      expect(await redis.ttl('rl:login:127.0.0.1')).toBe(60);

      const userCmds = server.commands.map((c) => c[0]?.toUpperCase());
      expect(userCmds.filter((c) => c === 'EVAL')).toHaveLength(2);
      expect(userCmds).not.toContain('INCR');
      expect(userCmds).not.toContain('EXPIRE');

      // 2) Pre-existing key stuck without TTL (TTL = -1) is automatically healed on next incr()
      await redis.set('otp:attempts:stuck-user', '3');
      expect(await redis.ttl('otp:attempts:stuck-user')).toBe(-1);

      const healedCount = await redis.incr('otp:attempts:stuck-user', 300);
      expect(healedCount).toBe(4);
      expect(await redis.ttl('otp:attempts:stuck-user')).toBe(300);

      // 3) Falls back cleanly to in-memory counter if raw.eval is unavailable on a test stub
      (redis.raw as unknown as { eval?: undefined }).eval = undefined;
      expect(await redis.incr('stub:counter', 30)).toBe(1);
      expect(await redis.incr('stub:counter', 30)).toBe(2);
    } finally {
      await clients.pop()?.quit();
      await server.close();
    }
  });

  it('checks ensureConnected() boolean result and fails fast when Redis is unreachable', async () => {
    const server = startMiniRespServer();
    const closedPort = await server.listen();
    await server.close();

    const offline = createRedisClient({
      url: `redis://127.0.0.1:${closedPort}`,
      connectTimeoutMs: 120,
      maxRetriesPerRequest: 0,
    });
    clients.push(offline);

    expect(await offline.connect()).toBe(false);
    expect(offline.isConnected()).toBe(false);
    expect(await offline.ping()).toBe(false);
    await expect(offline.get('k')).rejects.toThrow('Redis connection unavailable');
    await expect(offline.set('k', 'v', 10)).rejects.toThrow('Redis connection unavailable');
    await expect(offline.incr('k', 10)).rejects.toThrow('Redis connection unavailable');
  });
});
