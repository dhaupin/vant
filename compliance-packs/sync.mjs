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
 * Pack manifests stay the source of truth in compliance-packs/public/<name>/.
 * Each manifest is checked with the adapter contract validator
 * (web/kit/contracts/adapter-contract.js) before it enters the bundle.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { validatePack } = require("../web/kit/contracts/adapter-contract.js");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");
const TARGET = path.resolve(HERE, "..", "web", "dashboard", "functions", "lib", "compliance-packs.json");
const PIN = TARGET + ".sha256";
const TARGET_LABEL = "web/dashboard/functions/lib/compliance-packs.json";
const check = process.argv.includes("--check");

const packs = [];
for (const name of fs.readdirSync(PUBLIC_DIR).sort()) {
  const dir = path.join(PUBLIC_DIR, name);
  if (!fs.statSync(dir).isDirectory()) continue;
  const packJson = JSON.parse(fs.readFileSync(path.join(dir, "pack.json"), "utf8"));
  if (packJson.schemaVersion !== 1) throw new Error(`${name}: pack.json schemaVersion must be 1`);
  if (packJson.name !== name) throw new Error(`${name}: pack.json name must match the directory`);
  if (typeof packJson.version !== "string" || !/^\d+\.\d+(?:\.\d+)?$/.test(packJson.version)) {
    throw new Error(`${name}: pack.json version must be MAJOR.MINOR or MAJOR.MINOR.PATCH`);
  }
  if (
    typeof packJson.entry !== "string" ||
    !packJson.entry ||
    packJson.entry.startsWith("/") ||
    packJson.entry.includes("..")
  ) {
    throw new Error(`${name}: pack.json entry must name a file inside the pack directory`);
  }
  const entry = path.resolve(dir, packJson.entry);
  if (!entry.startsWith(dir + path.sep)) {
    throw new Error(`${name}: pack.json entry must stay inside the pack directory`);
  }
  const mod = await import(pathToFileURL(entry).href);
  const checked = validatePack(mod.default);
  if (!checked.ok) throw new Error(`${name}: ${checked.error}`);
  if (checked.pack.id !== name) {
    throw new Error(`${name}: the directory and manifest id must match`);
  }
  packs.push({ version: packJson.version, manifest: checked.pack });
}

const body = JSON.stringify({ packs }, null, 2) + "\n";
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
