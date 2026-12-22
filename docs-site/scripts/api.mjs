// Runs typedoc over the entry points in typedoc.json that exist. Older releases have
// fewer modules, and typedoc stops on an entry point it cannot find.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const site = join(dirname(fileURLToPath(import.meta.url)), "..");
const { entryPoints } = JSON.parse(readFileSync(join(site, "typedoc.json"), "utf8"));
const present = entryPoints.filter((entry) => existsSync(join(site, entry)));
const typedoc = join(site, "node_modules", "typedoc", "bin", "typedoc");

execFileSync(process.execPath, [typedoc, "--options", "typedoc.json", ...present], {
  cwd: site,
  stdio: "inherit",
});
