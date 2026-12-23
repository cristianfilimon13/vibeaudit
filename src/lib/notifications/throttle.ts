import { getRedisConnection } from "@/lib/queue/client";

const defaultTtlSeconds = 300;

export async function claimEmailThrottle(
  userId: string,
  ttlSeconds = defaultTtlSeconds
) {
  const redis = getRedisConnection();
  const key = `notif:email:throttle:${userId}`;
  const result = await redis.set(key, "1", "EX", ttlSeconds, "NX");
  return result === "OK";
}
