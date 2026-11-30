import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./paths.js";
import { localName, monthPath, remoteName, type PlannedShard } from "./shards.js";

// One shard from Hugging Face onto the laptop, safely repeatable:
// - the dataset's own listing says how big the file is and what its SHA-256 is;
// - a file already there with that size and checksum is not downloaded again;
// - a download goes to "<name>.part" and continues where it stopped (an HTTP Range request:
//   "send me the file from byte N on"), and only a file whose checksum matches gets its name.

const DATASET = "Lichess/standard-chess-games";
const ATTEMPTS = 6;
const IDLE_MS = 120_000;

interface Listed {
  size: number;
  sha256: string;
}

const listings = new Map<string, Map<string, Listed>>();
async function listed(s: PlannedShard): Promise<Listed> {
  const dir = monthPath(s);
  if (!listings.has(dir)) {
    const res = await fetch(`https://huggingface.co/api/datasets/${DATASET}/tree/main/${dir}`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`listing ${dir}: HTTP ${res.status}`);
    const files = (await res.json()) as { path: string; size: number; lfs?: { oid: string; size: number } }[];
    listings.set(dir, new Map(files.filter((f) => f.lfs).map((f) => [path.posix.basename(f.path), { size: f.lfs!.size, sha256: f.lfs!.oid }])));
  }
  const entry = listings.get(dir)!.get(remoteName(s));
  if (!entry) throw new Error(`${dir}/${remoteName(s)} is not in the dataset's listing`);
  return entry;
}

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

export interface Downloaded {
  file: string;
  bytes: number;
  seconds: number;
  // false: the file was already there, whole.
  downloaded: boolean;
}

export async function ensureShard(s: PlannedShard, onProgress?: (done: number, total: number) => void): Promise<Downloaded> {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const want = await listed(s);
  const file = path.join(DATA_DIR, localName(s));
  const started = Date.now();
  if (fs.existsSync(file) && fs.statSync(file).size === want.size && (await sha256(file)) === want.sha256) {
    return { file, bytes: want.size, seconds: 0, downloaded: false };
  }
  const part = `${file}.part`;
  const url = `https://huggingface.co/datasets/${DATASET}/resolve/main/${monthPath(s)}/${remoteName(s)}`;
  let lastError: unknown;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
      if (have > want.size) {
        fs.rmSync(part);
        have = 0;
      }
      if (have < want.size) {
        // A connection that goes quiet for 2 minutes is cut, and the next attempt continues.
        const quiet = new AbortController();
        let idle = setTimeout(() => quiet.abort(), IDLE_MS);
        const res = await fetch(url, { headers: have > 0 ? { Range: `bytes=${have}-` } : {}, signal: quiet.signal });
        // 206 = the server continues from `have`; a plain 200 starts over.
        if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
        if (res.status === 200) have = 0;
        const out = fs.createWriteStream(part, { flags: have > 0 ? "a" : "w" });
        let nextReport = have + 100 * 1024 * 1024;
        try {
          for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            if (!out.write(chunk)) await new Promise<void>((r) => out.once("drain", () => r()));
            have += chunk.length;
            clearTimeout(idle);
            idle = setTimeout(() => quiet.abort(), IDLE_MS);
            if (have >= nextReport) {
              onProgress?.(have, want.size);
              nextReport += 100 * 1024 * 1024;
            }
          }
        } finally {
          clearTimeout(idle);
          await new Promise<void>((r) => out.end(() => r()));
        }
      }
      if (fs.statSync(part).size !== want.size) throw new Error(`got ${fs.statSync(part).size} of ${want.size} bytes`);
      if ((await sha256(part)) !== want.sha256) {
        fs.rmSync(part);
        throw new Error("checksum mismatch: the download is thrown away");
      }
      fs.renameSync(part, file);
      return { file, bytes: want.size, seconds: Math.round((Date.now() - started) / 1000), downloaded: true };
    } catch (err) {
      lastError = err;
      if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, attempt * 15_000));
    }
  }
  throw new Error(`download of ${localName(s)} failed ${ATTEMPTS} times: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}
