import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const source = resolve(root, "src/ctf/web/ui");
const output = resolve(root, "dist/ctf/web/ui-dist");
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await build({ entryPoints: [resolve(source, "app.js")], outfile: resolve(output, "app.js"), bundle: true, minify: true, target: "es2022", platform: "browser" });
await cp(resolve(source, "index.html"), resolve(output, "index.html"));
await cp(resolve(source, "app.css"), resolve(output, "app.css"));
