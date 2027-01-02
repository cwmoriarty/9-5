// Builds dist/chrome and dist/firefox from extension/ and zips each one.
// Chrome warns about browser_specific_settings, so it is removed from the Chrome build.
import { cpSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const src = path.join(root, "extension");
const dist = path.join(root, "dist");
const manifest = JSON.parse(readFileSync(path.join(src, "manifest.json"), "utf8"));

// Guard against zipping a stale copy of hourscal.js.
const canonicalHc = readFileSync(path.join(root, "functions", "hourscal.js"), "utf8");
const extHc = readFileSync(path.join(src, "src", "hourscal.js"), "utf8");
if (canonicalHc !== extHc) {
    throw new Error("extension/src/hourscal.js is out of sync with functions/hourscal.js — run `npm run sync` first.");
}

rmSync(dist, { recursive: true, force: true });
for (const target of ["chrome", "firefox"]) {
    const out = path.join(dist, target);
    cpSync(src, out, {
        recursive: true,
        filter: (file) => path.basename(file) !== ".DS_Store",
    });
    const m = structuredClone(manifest);
    if (target === "chrome") delete m.browser_specific_settings;
    writeFileSync(path.join(out, "manifest.json"), JSON.stringify(m, null, 4) + "\n");
    const zip = path.join(dist, `9-5-${target}-${manifest.version}.zip`);
    execFileSync("zip", ["-qr", zip, ".", "-x", "*.DS_Store"], { cwd: out });
    console.log(`built ${path.relative(root, zip)}`);
}
