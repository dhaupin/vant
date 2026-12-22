#!/usr/bin/env node
/**
 * Sync the declarative compliance packs into the dashboard functions bundle.
 *
 * Cloudflare Pages Functions cannot read repo files at runtime, so the
 * validated packs ride a generated, hash-pinned JSON copy:
 *   web/dashboard/functions/lib/compliance-packs.json (+ .sha256)
 *
 * Usage:
 *   node compliance-packs/sync.mjs          # write the bundled copy + pin
 *   node compliance-packs/sync.mjs --check  # fail on drift (CI / tests)
 *
 * Pack manifests stay the source of truth in compliance-packs/public/<name>/
 * and are validated by `packstruct lint compliance-packs/ --deep` plus the
 * adapter contract validator in web/dashboard/test/compliance.test.ts.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");
const TARGET = path.resolve(HERE, "..", "web", "dashboard", "functions", "lib", "compliance-packs.json");
const PIN = TARGET + ".sha256";
const TARGET_LABEL = "web/dashboard/functions/lib/compliance-packs.json";
const CONTRACT = "vant-adapters/1";
const check = process.argv.includes("--check");

const packs = [];
for (const name of fs.readdirSync(PUBLIC_DIR).sort()) {
  const dir = path.join(PUBLIC_DIR, name);
  if (!fs.statSync(dir).isDirectory()) continue;
  const packJson = JSON.parse(fs.readFileSync(path.join(dir, "pack.json"), "utf8"));
  const entry = path.join(dir, String(packJson.entry || ""));
  const mod = await import(pathToFileURL(entry).href);
  const manifest = mod.default;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`${name}: the pack entry must default-export a manifest object`);
  }
  if (packJson.name !== name || manifest.id !== name) {
    throw new Error(`${name}: the directory, pack.json name and manifest id must match`);
  }
  packs.push({ id: name, version: String(packJson.version), manifest });
}

const body = JSON.stringify({ contract: CONTRACT, packs }, null, 2) + "\n";
const sha = crypto.createHash("sha256").update(body).digest("hex");

if (check) {
  const have = fs.existsSync(TARGET) ? fs.readFileSync(TARGET, "utf8") : "";
  const pin = fs.existsSync(PIN) ? fs.readFileSync(PIN, "utf8").trim().split(/\s+/)[0] : "";
  if (have !== body || pin !== sha) {
    console.error("[drift] compliance-packs bundle is stale. Run: node compliance-packs/sync.mjs");
    process.exit(1);
  }
  console.log(`[ok] compliance packs synced (${packs.length} pack(s))`);
  process.exit(0);
}

fs.writeFileSync(TARGET, body);
fs.writeFileSync(PIN, `${sha} ${TARGET_LABEL}\n`);
console.log(`[synced] ${TARGET_LABEL} (${packs.length} pack(s), pin ${sha.slice(0, 12)}...)`);
