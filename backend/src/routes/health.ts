import { Router } from "express";
import type { PositionStore } from "../lib/positions.js";
import { ATLAS_M0_MB, type StorageGate } from "../lib/storage.js";

export interface HealthDeps {
  getDbStatus: () => boolean;
  getQueueDepth: () => Promise<number>;
  version: string;
  // The deploy's short commit (lib/version.ts COMMIT), "dev" locally.
  commit?: string;
  cacheMs?: number;
  now?: () => number;
  // The storage gate (lib/storage.ts): its own 5-minute cache, so this costs no extra reads.
  storage?: Pick<StorageGate, "sizes" | "limitMb" | "referenceLimitMb">;
  // The position statistics (lib/positions.ts): its own 5-minute cache of the marker.
  positions?: Pick<PositionStore, "ready">;
}

// Always 200: Render's health check uses this route, and a 503 during a short Atlas hiccup
// would make Render restart a perfectly healthy API. The body says what is actually up.
export function healthRouter({ getDbStatus, getQueueDepth, version, commit = "dev", cacheMs = 5_000, now = Date.now, storage, positions }: HealthDeps): Router {
  const router = Router();

  // Health is polled often (Render, uptime pings, the web app), so the count query runs at most
  // once per cacheMs. Caching the promise means simultaneous requests share one query.
  let cached: { at: number; depth: Promise<number | null> } | null = null;
  function queueDepth(): Promise<number | null> {
    if (!cached || now() - cached.at >= cacheMs) {
      cached = { at: now(), depth: getQueueDepth().catch(() => null) };
    }
    return cached.depth;
  }

  router.get("/health", async (_req, res) => {
    const db = getDbStatus();
    // DB down: don't queue a count behind Mongoose's reconnect, just say we don't know.
    const [depth, sizes, positionsReady] = db ? await Promise.all([queueDepth(), storage?.sizes() ?? null, positions?.ready() ?? false]) : [null, null, false];
    res.json({
      ok: db,
      db,
      queueDepth: depth,
      version,
      commit,
      // Whether the published position statistics may be read: the marker says "ready" for
      // the set this code was built for (CLAUDE.md §7, the hard rule).
      ...(positions ? { positions: positionsReady ? "ready" : "not_available" } : {}),
      // All in MB of dataSize + indexSize (lib/storage.ts); a size is null when unreadable.
      // - storageMb: the PLAYER data; storageLimitMb: the size at which new players stop being
      //   imported (the gate).
      // - referenceMb: the position statistics and opening names; referenceLimitMb: their budget.
      // - totalMb: both together; atlasLimitMb: Atlas M0's quota.
      ...(storage
        ? {
            storageMb: sizes?.playersMb ?? null,
            storageLimitMb: storage.limitMb,
            referenceMb: sizes?.referenceMb ?? null,
            referenceLimitMb: storage.referenceLimitMb,
            totalMb: sizes?.totalMb ?? null,
            atlasLimitMb: ATLAS_M0_MB,
          }
        : {}),
    });
  });
  return router;
}
