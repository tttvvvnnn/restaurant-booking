import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { validateConfig, targets } from "../shared/guest/environment.mjs";
const [command, site] = process.argv.slice(2);
if (
  !Object.hasOwn(targets, site) ||
  !["build", "check", "dev", "start"].includes(command)
) {
  throw Error(
    "Usage: node tools/site.mjs <build|check|dev|start> <beer-bar|restaurant|chooser>",
  );
}
validateConfig(targets[site]);
const args =
  command === "start"
    ? [resolve(site, "dist/server/entry.mjs")]
    : [
        resolve("node_modules/astro/bin/astro.mjs"),
        command,
        "--root",
        resolve(site),
      ];
const child = spawn(process.execPath, args, { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => child.kill(signal));
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
