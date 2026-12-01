// Command-line flags of the scripts, read strictly: a flag that is there but wrong is an
// error, never silently "no limit". (`--stop-after` with its number missing used to run
// every shard.)

export class ArgError extends Error {}

export const hasFlag = (argv: readonly string[], name: string): boolean => argv.includes(`--${name}`);

// `--name N` with N a whole number >= 1. Not given at all: `fallback`.
export function countFlag(argv: readonly string[], name: string, fallback: number): number {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const raw = argv[i + 1];
  if (raw === undefined || !/^[0-9]+$/.test(raw) || Number(raw) < 1) {
    throw new ArgError(`--${name} needs a whole number of 1 or more after it${raw === undefined ? "" : ` (got "${raw}")`}`);
  }
  return Number(raw);
}

// Any flag that isn't one of `known` is an error too: a typo must not start the real thing.
export function rejectUnknownFlags(argv: readonly string[], known: readonly string[]): void {
  for (const a of argv) {
    if (a.startsWith("--") && !known.includes(a.slice(2))) throw new ArgError(`unknown flag ${a} (known: ${known.map((k) => `--${k}`).join(", ")})`);
  }
}
