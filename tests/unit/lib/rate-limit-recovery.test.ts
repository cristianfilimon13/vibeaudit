import net from "node:net";

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// A Redis outage must not leave limiter commands behind. If the client keeps
// them and sends them when Redis comes back, the failed sign-ins of an old
// outage count again and lock the owner out for a new window, and a late DEL
// can erase a newer counter. This test runs the real ioredis client against a
// small RESP server in this process, takes the server down, and brings it back.

/** Splits RESP arrays (`*N` of `$len` strings) off the front of `buffer`. */
function parseCommands(buffer: string): { commands: string[][]; rest: string } {
  const commands: string[][] = [];
  let pos = 0;
  while (pos < buffer.length) {
    const headerEnd = buffer.indexOf("\r\n", pos);
    if (headerEnd < 0) break;
    const count = Number(buffer.slice(pos + 1, headerEnd));
    let cursor = headerEnd + 2;
    const args: string[] = [];
    while (args.length < count) {
      const lengthEnd = buffer.indexOf("\r\n", cursor);
      if (lengthEnd < 0) break;
      const length = Number(buffer.slice(cursor + 1, lengthEnd));
      const start = lengthEnd + 2;
      if (buffer.length < start + length + 2) break;
      args.push(buffer.slice(start, start + length));
      cursor = start + length + 2;
    }
    if (args.length < count) break;
    commands.push(args);
    pos = cursor;
  }
  return { commands, rest: buffer.slice(pos) };
}

function reply(name: string): string {
  switch (name) {
    case "INFO":
      return "$9\r\nloading:0\r\n";
    case "EVAL":
      // The fixed-window script returns [count, ttl].
      return "*2\r\n:1\r\n:900000\r\n";
    case "DEL":
      return ":1\r\n";
    default:
      return "+OK\r\n";
  }
}

/** `readyDelayMs` holds back the INFO reply, the last step before ioredis is ready. */
function fakeRedis({ readyDelayMs = 0 }: { readyDelayMs?: number } = {}) {
  const received: { name: string; key: string | undefined }[] = [];
  const sockets = new Set<net.Socket>();
  let server: net.Server | null = null;
  let port = 0;
  // `silent`: the server still takes commands but answers only INFO.
  let silent = false;
  let stopping = false;
  let closedByClient = 0;

  const serve = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      if (!stopping) closedByClient++;
    });
    socket.setEncoding("latin1");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      const parsed = parseCommands(buffer + chunk);
      buffer = parsed.rest;
      for (const args of parsed.commands) {
        const name = (args[0] ?? "").toUpperCase();
        // EVAL script numkeys key …; DEL key.
        received.push({ name, key: name === "EVAL" ? args[3] : args[1] });
        if (name === "INFO" && readyDelayMs > 0) {
          setTimeout(() => socket.write(reply(name)), readyDelayMs);
        } else if (silent && name !== "INFO") {
          continue;
        } else {
          socket.write(reply(name));
        }
      }
    });
  };

  return {
    received,
    url: () => `redis://127.0.0.1:${port}`,
    closedByClient: () => closedByClient,
    silence: () => {
      silent = true;
    },
    async start() {
      const listening = net.createServer(serve);
      await new Promise<void>((resolve) => listening.listen(port, "127.0.0.1", resolve));
      port = (listening.address() as net.AddressInfo).port;
      server = listening;
    },
    async stop() {
      stopping = true;
      for (const socket of sockets) socket.destroy();
      const closing = server;
      server = null;
      if (closing) await new Promise<void>((resolve) => closing.close(() => resolve()));
      stopping = false;
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const KEY = "rl:login:outage";
const PROBE = "rl:login:probe";
const options = { windowMs: 15 * 60 * 1000, maxRequests: 10 };

async function limiterAgainst(redis: ReturnType<typeof fakeRedis>) {
  vi.stubEnv("REDIS_URL", redis.url());
  vi.resetModules();
  const limiter = await import("@/lib/rate-limit");
  const sent = (name: string, key: string) =>
    redis.received.filter((command) => command.name === name && command.key === key).length;
  // Wait until a new command reaches the server: the client is ready.
  const waitUntilServed = async () => {
    for (let tries = 0; tries < 40 && sent("EVAL", PROBE) === 0; tries++) {
      await limiter.redisRateLimit(PROBE, options);
      await sleep(100);
    }
    expect(sent("EVAL", PROBE)).toBeGreaterThan(0);
  };
  return { ...limiter, sent, waitUntilServed };
}

describe("the limiter after a Redis outage", () => {
  it("does not send the commands of the outage when Redis comes back", async () => {
    const redis = fakeRedis();
    await redis.start();
    const { clearRateLimit, redisRateLimit, sent, waitUntilServed } = await limiterAgainst(redis);

    try {
      await redisRateLimit(KEY, options);
      expect(sent("EVAL", KEY)).toBe(1);

      await redis.stop();
      const duringOutage = await Promise.all(
        Array.from({ length: 10 }, () => redisRateLimit(KEY, options))
      );
      await clearRateLimit(KEY);
      expect(duringOutage.every((result) => !result.limited)).toBe(true);

      // The client tries to reconnect and fails a few times.
      await sleep(1_000);
      await redis.start();

      await waitUntilServed();

      expect(sent("EVAL", KEY)).toBe(1);
      expect(sent("DEL", KEY)).toBe(0);
    } finally {
      await redis.stop();
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it("does not send a command after its caller gave up on a slow connection", async () => {
    // The connection opens, but Redis needs 1.2 s before it is ready: past the
    // deadline of every call below, within the 2 s socket timeout.
    const redis = fakeRedis({ readyDelayMs: 1_200 });
    await redis.start();
    const { clearRateLimit, redisRateLimit, sent, waitUntilServed } = await limiterAgainst(redis);

    try {
      const beforeReady = await Promise.all(
        Array.from({ length: 10 }, () => redisRateLimit(KEY, options))
      );
      await clearRateLimit(KEY);
      expect(beforeReady.every((result) => !result.limited)).toBe(true);

      await waitUntilServed();

      expect(sent("EVAL", KEY)).toBe(0);
      expect(sent("DEL", KEY)).toBe(0);
    } finally {
      await redis.stop();
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it("drops a connection that stops answering, so unanswered commands do not pile up", async () => {
    const redis = fakeRedis();
    await redis.start();
    const { redisRateLimit } = await limiterAgainst(redis);

    try {
      await redisRateLimit(KEY, options);
      redis.silence();

      const unanswered = await Promise.all(
        Array.from({ length: 5 }, () => redisRateLimit(KEY, options))
      );
      expect(unanswered.every((result) => !result.limited)).toBe(true);

      // The client closes the silent connection, which rejects the commands
      // still waiting in it, and opens a new one.
      await sleep(3_000);
      expect(redis.closedByClient()).toBeGreaterThan(0);
    } finally {
      await redis.stop();
      vi.unstubAllEnvs();
    }
  }, 20_000);
});
