import type { Redis } from "ioredis";
import { AppError } from "../../shared/http/errors.js";
import type { RiderLocationInput } from "./types.js";

export const riderGeoKey = "riders:geo";
export const riderLastSeenKey = "riders:last_seen";
export const riderOfflineAfterMs = 60_000;

const updateLocationScript = `
local time = redis.call('TIME')
local received_at = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call('GEOADD', KEYS[1], ARGV[3], ARGV[2], ARGV[1])
redis.call('ZADD', KEYS[2], received_at, ARGV[1])
redis.call('HSET', KEYS[3],
  'lat', ARGV[2],
  'lng', ARGV[3],
  'received_at', received_at)
if ARGV[4] ~= '' then
  redis.call('HSET', KEYS[3], 'speed', ARGV[4])
else
  redis.call('HDEL', KEYS[3], 'speed')
end
if ARGV[5] ~= '' then
  redis.call('HSET', KEYS[3], 'heading', ARGV[5])
else
  redis.call('HDEL', KEYS[3], 'heading')
end
return received_at
`;

const cleanupOfflineScript = `
local riders = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])
local removed = 0
for _, rider_id in ipairs(riders) do
  local latest = redis.call('ZSCORE', KEYS[2], rider_id)
  if latest and tonumber(latest) <= tonumber(ARGV[1]) then
    redis.call('ZREM', KEYS[2], rider_id)
    redis.call('ZREM', KEYS[1], rider_id)
    redis.call('DEL', ARGV[3] .. rider_id)
    removed = removed + 1
  end
end
return removed
`;

interface GeoSearchEntry {
  rider_id: string;
  distance_km: number;
  lng: number;
  lat: number;
}

export async function updateRiderLocation(
  redis: Redis,
  riderId: string,
  location: RiderLocationInput,
): Promise<number> {
  try {
    const result = await redis.eval(
      updateLocationScript,
      3,
      riderGeoKey,
      riderLastSeenKey,
      latestLocationKey(riderId),
      riderId,
      String(location.lat),
      String(location.lng),
      location.speed === undefined ? "" : String(location.speed),
      location.heading === undefined ? "" : String(location.heading),
    );
    const receivedAt = Number(result);
    if (!Number.isSafeInteger(receivedAt)) {
      throw new Error("Redis location script returned an invalid timestamp");
    }
    return receivedAt;
  } catch {
    throw new AppError(
      503,
      "LOCATION_STORE_UNAVAILABLE",
      "Rider location could not be stored",
    );
  }
}

export async function findNearestFreshRiders(
  redis: Redis,
  input: {
    lat: number;
    lng: number;
    radiusKm: number;
    limit?: number;
  },
): Promise<GeoSearchEntry[]> {
  const limit = input.limit ?? 20;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 5000 ||
    !Number.isFinite(input.radiusKm) ||
    input.radiusKm <= 0
  ) {
    throw new RangeError("Invalid nearest-rider search bounds");
  }
  const now = await redis.time();
  const nowMs = Number(now[0]) * 1000 + Math.floor(Number(now[1]) / 1000);
  const minimumReceivedAt = nowMs - riderOfflineAfterMs;
  let candidateCount = Math.min(Math.max(limit, 1), 16);

  while (true) {
    const raw = await redis.geosearch(
      riderGeoKey,
      "FROMLONLAT",
      String(input.lng),
      String(input.lat),
      "BYRADIUS",
      String(input.radiusKm),
      "km",
      "ASC",
      "COUNT",
      String(candidateCount),
      "WITHDIST",
      "WITHCOORD",
    );
    const entries = raw.map(parseGeoSearchEntry);
    const scores = entries.length
      ? await redis.zmscore(
          riderLastSeenKey,
          ...entries.map((entry) => entry.rider_id),
        )
      : [];
    const fresh = entries.filter((_, index) => {
      const score = scores[index];
      return (
        score !== null &&
        score !== undefined &&
        Number(score) > minimumReceivedAt
      );
    });
    if (
      fresh.length >= limit ||
      entries.length < candidateCount ||
      candidateCount >= 5000
    ) {
      return fresh.slice(0, limit);
    }
    candidateCount = Math.min(candidateCount * 2, 5000);
  }
}

export async function isRiderFresh(
  redis: Redis,
  riderId: string,
): Promise<boolean> {
  const now = await redis.time();
  const nowMs = Number(now[0]) * 1000 + Math.floor(Number(now[1]) / 1000);
  const score = await redis.zscore(riderLastSeenKey, riderId);
  return score !== null && Number(score) > nowMs - riderOfflineAfterMs;
}

export async function cleanupOfflineRiders(
  redis: Redis,
  cutoffMs: number,
  batchSize = 500,
): Promise<number> {
  if (
    !Number.isSafeInteger(cutoffMs) ||
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > 5000
  ) {
    throw new RangeError("Invalid offline cleanup bounds");
  }
  const removed = await redis.eval(
    cleanupOfflineScript,
    2,
    riderGeoKey,
    riderLastSeenKey,
    cutoffMs,
    batchSize,
    "rider:location:",
  );
  return Number(removed);
}

export function latestLocationKey(riderId: string): string {
  return `rider:location:${riderId}`;
}

function parseGeoSearchEntry(value: unknown): GeoSearchEntry {
  if (!Array.isArray(value) || value.length < 3) {
    throw new Error("Redis GEOSEARCH returned an invalid result");
  }
  const riderId = value[0];
  const distance = Number(value[1]);
  const coordinates = value[2];
  if (
    typeof riderId !== "string" ||
    !Number.isFinite(distance) ||
    !Array.isArray(coordinates) ||
    coordinates.length < 2
  ) {
    throw new Error("Redis GEOSEARCH returned an invalid result");
  }
  const lng = Number(coordinates[0]);
  const lat = Number(coordinates[1]);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
    throw new Error("Redis GEOSEARCH returned invalid coordinates");
  }
  return {
    rider_id: riderId,
    distance_km: distance,
    lng,
    lat,
  };
}
