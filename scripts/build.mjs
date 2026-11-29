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

rmSync(dist, { recursive: true, force: true });
for (const target of ["chrome", "firefox"]) {
    const out = path.join(dist, target);
    cpSync(src, out, { recursive: true });
    const m = structuredClone(manifest);
    if (target === "chrome") delete m.browser_specific_settings;
    writeFileSync(path.join(out, "manifest.json"), JSON.stringify(m, null, 4) + "\n");
    const zip = path.join(dist, `maps-hours-calendar-${target}-${manifest.version}.zip`);
    execFileSync("zip", ["-qr", zip, "."], { cwd: out });
    console.log(`built ${path.relative(root, zip)}`);
}
