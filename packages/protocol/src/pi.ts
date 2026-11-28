import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The pinned version is whatever `@earendil-works/pi-coding-agent` is installed at, so
// package.json stays its only source. `entry` is `import.meta.resolve` of that package from
// the caller, which alone can resolve it. The package does not export its `package.json`,
// hence the walk up from its entry file.
export function pinnedPiVersion(entry: string): string {
  let dir = dirname(fileURLToPath(entry));
  for (;;) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (manifest.name === "@earendil-works/pi-coding-agent") {
        return String(manifest.version);
      }
    } catch {
      // no manifest in this directory
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error("cannot find the installed @earendil-works/pi-coding-agent");
    }
    dir = parent;
  }
}

export function samePiVersion(a: string, b: string): boolean {
  return a.trim().replace(/^v/, "") === b.trim().replace(/^v/, "");
}
