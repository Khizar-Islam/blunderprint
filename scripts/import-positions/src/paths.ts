import path from "node:path";
import { fileURLToPath } from "node:url";

// Every folder the import writes to. All of them are in .gitignore: data files are never committed.
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The downloaded parquet shards (at most two at a time: ~1 GB each).
export const DATA_DIR = path.join(ROOT, "data");
// The local DuckDB file(s): the counts, and from chunk C the import log.
export const WORK_DIR = path.join(ROOT, "work");
// Where DuckDB spills to disk when a query doesn't fit in its memory limit.
export const SPILL_DIR = path.join(ROOT, "spill");
// Reports and the pruned documents.
export const OUT_DIR = path.join(ROOT, "out");

// A file path as DuckDB SQL wants it inside single quotes: forward slashes, quotes doubled.
export function sqlPath(file: string): string {
  return path.resolve(file).replaceAll("\\", "/").replaceAll("'", "''");
}
