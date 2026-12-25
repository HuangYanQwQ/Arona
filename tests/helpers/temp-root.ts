import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TempRoot {
  dir: string;
  cleanup(): void;
}

export function makeTempRoot(prefix = "arona-wb-"): TempRoot {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, "state"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "work"), { recursive: true, mode: 0o700 });
  return {
    dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
