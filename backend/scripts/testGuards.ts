import type { Evictor } from "../src/lib/eviction.js";
import type { GuardLimits, Guards } from "../src/lib/guards.js";
import type { StorageGate } from "../src/lib/storage.js";
import { createVisitorKey } from "../src/lib/visitor.js";

// Guards for route tests: generous limits unless a test lowers one, a fixed salt, and a storage
// gate whose size the test sets (no dbStats).
export const TEST_SALT = "test-salt-test-salt-test-salt-32";

// usedMb is the PLAYER data (what the gate compares); referenceMb is the position statistics and
// opening names beside it.
export function fakeStorage(
  usedMb: number | null = 10,
  limitMb = 120,
  referenceMb = 0,
): StorageGate & { set(mb: number | null): void; setReference(mb: number): void } {
  let used = usedMb;
  let reference = referenceMb;
  const totalLimitMb = 490;
  return {
    limitMb,
    referenceLimitMb: 300,
    totalLimitMb,
    usedMb: async () => used,
    sizes: async () => (used === null ? null : { playersMb: used, referenceMb: reference, totalMb: Math.round((used + reference) * 10) / 10 }),
    full: async () => used !== null && used >= limitMb,
    totalFull: async () => used !== null && used + reference >= totalLimitMb,
    reset() {},
    set(mb) {
      used = mb;
    },
    setReference(mb) {
      reference = mb;
    },
  };
}

export function testGuards(limits: Partial<GuardLimits> = {}, storage: StorageGate = fakeStorage(), now?: () => Date, evictor?: Evictor): Guards {
  return {
    visitorKey: createVisitorKey(TEST_SALT),
    limits: {
      importsPerHour: 100,
      importsPerDay: 100,
      reportsPerDay: 100,
      asksPerHour: 100,
      asksPerDay: 100,
      requestsPerMinute: 10_000,
      newPlayersPerDay: 100,
      importQueueMax: 100,
      coachQueueMax: 100,
      ...limits,
    },
    storage,
    ...(now ? { now } : {}),
    ...(evictor ? { evictor } : {}),
  };
}
