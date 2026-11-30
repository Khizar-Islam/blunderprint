// Which shards the full import reads (Stage 4 chunk C; chosen 30 Nov 2026 from the dataset's
// file listing on Hugging Face).
//
// About 1 GB of games from each of the last 11 months, 2024-11 .. 2025-09:
// - a 2025 month is 62-72 shards of ~1 GB (one shard is about half a day of play): ONE shard;
// - 2024-11 and 2024-12 are 385 and 411 shards of ~170 MB: SIX shards in a row, the same
//   amount of games.
// The shards of a month are in time order, so the index picks the days: spread over the
// month, a different part of it each time, and never its last day (the last shard of
// 2025-09 had 91,358 games with no result yet, 6.5% of it).
//
// The order is the order they are imported in. 2025-06 #32 is first because chunk B already
// measured it: its result here is compared with that measurement.

export interface PlannedShard {
  month: string; // "2025-06"
  index: number;
  of: number; // shards in that month, part of the file's name
}

const one = (month: string, index: number, of: number): PlannedShard => ({ month, index, of });
const run = (month: string, from: number, count: number, of: number): PlannedShard[] => Array.from({ length: count }, (_, i) => one(month, from + i, of));

export const PLAN: PlannedShard[] = [
  one("2025-06", 32, 65),
  one("2025-09", 18, 62),
  one("2025-08", 40, 66),
  one("2025-07", 5, 66),
  one("2025-05", 27, 67),
  one("2025-04", 52, 65),
  one("2025-03", 10, 69),
  one("2025-02", 45, 64),
  one("2025-01", 20, 72),
  ...run("2024-12", 280, 6, 411),
  ...run("2024-11", 150, 6, 385),
];

const pad = (n: number) => String(n).padStart(5, "0");
// The file's name in the dataset, and ours on disk (the month in front: names repeat across months).
export const remoteName = (s: PlannedShard) => `train-${pad(s.index)}-of-${pad(s.of)}.parquet`;
export const localName = (s: PlannedShard) => `${s.month}-${remoteName(s)}`;
export const monthPath = (s: PlannedShard) => `data/year=${s.month.slice(0, 4)}/month=${s.month.slice(5)}`;
