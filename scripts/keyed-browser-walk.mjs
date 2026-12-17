#!/usr/bin/env node
/**
 * keyed-browser-walk.mjs — repeatable browser walk against a running keyed
 * preview stack.
 *
 * It drives the real dashboard UI with puppeteer-core:
 *   1. sign in (or reuse an existing session) as admin and viewer via email
 *      OTP through the local dev mail sink, or accept session cookies
 *   2. mint a short-lived operator-seat token (`vant guest seat`) and bind
 *      it through Settings
 *   3. issue two guests on /guests, revoke the first from its roster row
 *   4. mint a pairing voucher on /pairing
 *   5. switch back to the active guest token through Settings and prove the
 *      admin pod call is refused as guest-only
 *   6. prove a live viewer session cannot bind an operator seat, cannot read
 *      /api/users, and sees no operator controls in Settings
 *
 * Usage:
 *   node scripts/keyed-browser-walk.mjs [--help]
 *
 * Environment:
 *   WALK_BASE_URL        dashboard origin (default http://localhost:3001)
 *   WALK_PROPERTY        property id for ?p= (default local)
 *   WALK_MAIL_URL        dev mail sink latest-message endpoint
 *                        (default http://127.0.0.2:5468/latest)
 *   WALK_ADMIN_EMAIL     admin email for OTP login (default admin@local.test)
 *   WALK_VIEWER_EMAIL    viewer email for OTP login (default viewer@local.test)
 *   WALK_ADMIN_COOKIE    existing bdash_session cookie value (skips admin login)
 *   WALK_VIEWER_COOKIE   existing bdash_session cookie value (skips viewer login)
 *   WALK_OPERATOR_TOKEN  existing vopcap_ token (skips CLI minting)
 *   WALK_TIMEOUT_MS      per-wait timeout in ms (default 25000)
 *   CHROME_PATH / PUPPETEER_EXECUTABLE_PATH
 *                        Chrome/Chromium executable for a local browser
 *   WALK_BROWSER_WS      remote Chrome DevTools WebSocket URL (connect mode)
 *   WALK_HEADED=1        run a local browser headed instead of headless
 *
 * The CLI mint uses `node bin/vant.js guest seat --name <name>` from the
 * scratch pod directory `.agent_tmp/devpod`. Tokens, cookies, voucher codes,
 * and OTP codes are never printed.
 */
import puppeteer from "puppeteer-core";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV_POD_CWD = path.join(REPO_ROOT, ".agent_tmp", "devpod");

const USAGE = `Usage: node scripts/keyed-browser-walk.mjs

Runs the full keyed-pod dashboard walk in a real browser and exits 0 on PASS
or 1 on FAIL.

Required at runtime:
  one of CHROME_PATH / PUPPETEER_EXECUTABLE_PATH (local Chrome/Chromium)
  or WALK_BROWSER_WS (remote browser WebSocket endpoint)

Optional environment:
  WALK_BASE_URL=http://localhost:3001
  WALK_PROPERTY=local
  WALK_MAIL_URL=http://127.0.0.2:5468/latest
  WALK_ADMIN_EMAIL=admin@local.test
  WALK_VIEWER_EMAIL=viewer@local.test
  WALK_ADMIN_COOKIE=<bdash_session value>
  WALK_VIEWER_COOKIE=<bdash_session value>
  WALK_OPERATOR_TOKEN=<vopcap_...>
  WALK_TIMEOUT_MS=25000
  WALK_HEADED=1

Secrets (tokens, cookies, voucher codes, OTP codes) are never printed.`;

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const BASE_URL = (process.env.WALK_BASE_URL || "http://localhost:3001").replace(/\/+$/, "");
const PROPERTY = process.env.WALK_PROPERTY || "local";
const MAIL_URL = process.env.WALK_MAIL_URL || "http://127.0.0.2:5468/latest";
const ADMIN_EMAIL = process.env.WALK_ADMIN_EMAIL || "admin@local.test";
const VIEWER_EMAIL = process.env.WALK_VIEWER_EMAIL || "viewer@local.test";
const ADMIN_COOKIE = process.env.WALK_ADMIN_COOKIE || "";
const VIEWER_COOKIE = process.env.WALK_VIEWER_COOKIE || "";
const OPERATOR_OVERRIDE = process.env.WALK_OPERATOR_TOKEN || "";
const TIMEOUT_MS = positiveInt(process.env.WALK_TIMEOUT_MS, 25_000);

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Never let a credential ride into output through an error string. */
function redact(value) {
  return String(value ?? "")
    .replace(/vopcap_[a-f0-9_]+/gi, "[redacted-operator-token]")
    .replace(/vguest_[a-f0-9_]+/gi, "[redacted-guest-token]")
    .replace(/vhpair-[A-Za-z0-9-]+/g, "[redacted-voucher]")
    .replace(/bsess_[A-Za-z0-9_-]+/g, "[redacted-session]")
    .replace(/\b\d{6}\b/g, "[redacted-code]");
}

function fail(message) {
  throw new Error(redact(message));
}

function urlFor(route) {
  return new URL(route, `${BASE_URL}/`).href;
}

function pageUrl(route) {
  const url = new URL(route, `${BASE_URL}/`);
  url.searchParams.set("p", PROPERTY);
  return url.href;
}

const results = [];
let currentStep = "startup";

function pass(step, detail = "") {
  results.push({ step, ok: true, detail });
  console.log(`PASS  ${step}${detail ? ` — ${redact(detail)}` : ""}`);
}

function markFail(step, error) {
  results.push({ step, ok: false, detail: redact(error.message || error) });
  console.log(`FAIL  ${step} — ${redact(error.message || error)}`);
}

async function step(name, fn) {
  currentStep = name;
  try {
    const detail = await fn();
    pass(name, detail || "");
  } catch (error) {
    markFail(name, error);
    throw error;
  }
}

async function createContext(browser) {
  if (typeof browser.createBrowserContext === "function") {
    return browser.createBrowserContext();
  }
  if (typeof browser.createIncognitoBrowserContext === "function") {
    return browser.createIncognitoBrowserContext();
  }
  throw new Error("this browser does not expose a new browser context");
}

async function newWalkPage(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(TIMEOUT_MS);
  page.setDefaultNavigationTimeout(TIMEOUT_MS);
  await page.setViewport({ width: 1280, height: 900 });
  return page;
}

async function openRoute(page, route) {
  await page.goto(pageUrl(route), { waitUntil: "domcontentloaded", timeout: TIMEOUT_MS });
  await sleep(350);
}

async function setSessionCookie(page, value) {
  const target = new URL(BASE_URL);
  await page.setCookie({
    name: "bdash_session",
    value,
    url: target.origin + "/",
    httpOnly: true,
    secure: target.protocol === "https:",
    sameSite: "Strict",
  });
}

async function probeSession(page) {
  return page.evaluate(async (property) => {
    try {
      const res = await fetch(`/api/auth/session?p=${encodeURIComponent(property)}`, {
        credentials: "include",
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    } catch (error) {
      return { status: 0, body: null, error: String(error && error.message ? error.message : error) };
    }
  }, PROPERTY);
}

function mailCandidates(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap(mailCandidates);
  if (typeof value === "string") return [value];
  if (typeof value !== "object") return [];
  const out = [];
  for (const key of ["code", "text", "body", "message", "content"]) {
    if (typeof value[key] === "string") out.push(value[key]);
  }
  for (const key of ["mail", "latest", "messages", "mails", "inbox"]) {
    if (value[key]) out.push(...mailCandidates(value[key]));
  }
  return out;
}

function pickMailFor(data, email) {
  if (!data || typeof data !== "object") return data;
  const list = Array.isArray(data.messages)
    ? data.messages
    : Array.isArray(data.mails)
      ? data.mails
      : data.mail
        ? [data.mail]
        : [data];
  const want = email.trim().toLowerCase();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const to = String(item.to ?? item.email ?? item.recipient ?? "").trim().toLowerCase();
    if (!to) return item;
    if (to === want || (Array.isArray(item.to) && item.to.map((x) => String(x).toLowerCase()).includes(want))) {
      return item;
    }
  }
  return null;
}

function extractOtp(mail) {
  if (!mail) return null;
  if (mail.code && /^\d{6}$/.test(String(mail.code).trim())) return String(mail.code).trim();
  const candidates = mailCandidates(mail);
  for (const text of candidates) {
    const m = /(?:^|\D)(\d{6})(?:\D|$)/.exec(text);
    if (m) return m[1];
  }
  return null;
}

async function latestOtp(email, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let lastProblem = "no code found";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(MAIL_URL, { headers: { accept: "application/json" } });
      if (res.ok) {
        const raw = await res.text();
        let data;
        try {
          data = JSON.parse(raw);
        } catch {
          data = { text: raw };
        }
        const mail = pickMailFor(data, email);
        const code = extractOtp(mail);
        if (code) return code;
        lastProblem = mail ? "latest mail has no 6-digit code" : "latest mail is for another address";
      } else {
        lastProblem = `mail sink answered HTTP ${res.status}`;
      }
    } catch (error) {
      lastProblem = `mail sink unreachable: ${error && error.message ? error.message : error}`;
    }
    await sleep(250);
  }
  throw new Error(`could not read OTP from ${MAIL_URL}: ${lastProblem}`);
}

async function logout(page) {
  await page.evaluate(async () => {
    await fetch("/api/auth/session", { method: "DELETE", credentials: "include" }).catch(() => null);
  });
  await sleep(200);
}

async function otpLogin(page, email) {
  const requested = await page.evaluate(async (addr) => {
    try {
      const res = await fetch("/api/auth/request-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email: addr }),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    } catch (error) {
      return { status: 0, body: null, error: String(error && error.message ? error.message : error) };
    }
  }, email);
  if (!requested.body || typeof requested.status !== "number") {
    fail(`OTP request failed: ${requested.error || "no response"}`);
  }
  if (!(requested.status >= 200 && requested.status < 300)) {
    const code = requested.body && typeof requested.body.error === "string" ? requested.body.error : "request refused";
    fail(`OTP request refused (HTTP ${requested.status}, ${code})`);
  }
  const code = await latestOtp(email);
  const verified = await page.evaluate(async ({ addr, otp }) => {
    try {
      const res = await fetch("/api/auth/verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email: addr, code: otp }),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    } catch (error) {
      return { status: 0, body: null, error: String(error && error.message ? error.message : error) };
    }
  }, { addr: email, otp: code });
  if (!(verified.status >= 200 && verified.status < 300) || !verified.body || verified.body.ok !== true) {
    const codeName = verified.body && typeof verified.body.error === "string" ? verified.body.error : "verify refused";
    fail(`OTP verify failed (HTTP ${verified.status}, ${codeName})`);
  }
}

async function ensureIdentity(page, expectedRole, { cookie, email }) {
  await openRoute(page, "/settings");
  if (cookie) {
    await setSessionCookie(page, cookie.trim());
    await openRoute(page, "/settings");
    const probed = await probeSession(page);
    if (probed.status !== 200 || !probed.body || probed.body.role !== expectedRole) {
      fail(`cookie session is not ${expectedRole} (HTTP ${probed.status})`);
    }
    return "cookie";
  }
  const existing = await probeSession(page);
  if (existing.status === 200 && existing.body && existing.body.role === expectedRole) {
    await openRoute(page, "/settings");
    return "existing session";
  }
  if (existing.status === 200) {
    await logout(page);
  }
  await otpLogin(page, email);
  // Re-enter the app after the cookie is set so AuthGate re-probes the session.
  await openRoute(page, "/settings");
  const verified = await probeSession(page);
  if (verified.status !== 200 || !verified.body || verified.body.role !== expectedRole) {
    fail(`OTP login did not yield the ${expectedRole} role (HTTP ${verified.status})`);
  }
  return "email OTP";
}

async function elementOrInner(page, selectors) {
  for (const sel of selectors) {
    try {
      const handle = await page.$(sel);
      if (!handle) continue;
      const isControl = await handle.evaluate((node) => {
        const tag = node && node.tagName ? node.tagName.toLowerCase() : "";
        return tag === "input" || tag === "textarea" || tag === "button" || tag === "a";
      });
      if (isControl) return handle;
      const inner = await handle.$("input, textarea, button, a");
      if (inner) {
        await handle.dispose().catch(() => {});
        return inner;
      }
      await handle.dispose().catch(() => {});
    } catch {
      // try the next selector
    }
  }
  return null;
}

async function waitForElement(page, selectors, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const el = await elementOrInner(page, selectors);
    if (el) return el;
    await sleep(150);
  }
  fail(`element not found (${selectors.join(" | ")})`);
}

async function waitForButton(page, testId, labels, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  const idSelectors = [
    `button[data-testid="${testId}"]`,
    `[data-testid="${testId}"]`,
  ];
  while (Date.now() < deadline) {
    const direct = await elementOrInner(page, idSelectors);
    if (direct) return direct;
    const found = await page.evaluateHandle((wantedLabels) => {
      const nodes = [...document.querySelectorAll("button, a")];
      for (const label of wantedLabels) {
        const needle = label.toLowerCase();
        const node = nodes.find((n) => (n.innerText || "").trim().toLowerCase() === needle)
          || nodes.find((n) => (n.innerText || "").trim().toLowerCase().includes(needle));
        if (node) return node;
      }
      return null;
    }, labels);
    const el = found.asElement();
    if (el) return el;
    await found.dispose().catch(() => {});
    await sleep(150);
  }
  fail(`button not found (${testId || labels.join(" / ")})`);
}

async function fillHandle(page, handle, value) {
  await handle.click({ clickCount: 3 }).catch(() => handle.focus());
  await handle.evaluate((node) => {
    try {
      node.focus();
      if (typeof node.select === "function") node.select();
    } catch {
      // best effort
    }
  });
  await page.keyboard.press("Backspace").catch(() => {});
  await handle.type(value, { delay: 5 });
}

async function clickHandle(handle) {
  await handle.click();
}

async function bodyText(page) {
  return page.evaluate(() => document.body ? document.body.innerText : "");
}

async function waitForBody(page, needles, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await bodyText(page);
    for (const needle of needles) {
      if (typeof needle === "string" ? text.includes(needle) : needle.test(text)) return text;
    }
    await sleep(150);
  }
  fail(`expected page text not found (${needles.map(String).join(" / ")})`);
}

async function waitForSession(page, predicate, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await probeSession(page);
    if (last.status === 200 && last.body && predicate(last.body)) return last.body;
    await sleep(250);
  }
  fail(`session did not reach the expected state (last HTTP ${last ? last.status : "none"})`);
}

async function mintOperatorToken() {
  if (OPERATOR_OVERRIDE) {
    const token = OPERATOR_OVERRIDE.trim();
    if (!/^vopcap_[a-f0-9]{6,32}_[a-f0-9]{24,128}$/.test(token)) {
      fail("WALK_OPERATOR_TOKEN is not a vopcap_ operator seat token");
    }
    return token;
  }
  if (!existsSync(DEV_POD_CWD)) {
    fail("scratch pod directory .agent_tmp/devpod is missing; start the dev stack or set WALK_OPERATOR_TOKEN");
  }
  const name = `walk-browser-${Date.now().toString(36)}`;
  const result = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, "bin", "vant.js"), "guest", "seat", "--name", name],
    {
      cwd: DEV_POD_CWD,
      env: { ...process.env, VANT_TOOL_TIER: process.env.VANT_TOOL_TIER || "all" },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  const stdout = result.stdout || "";
  const stderr = result.stderr || "";
  const match = stdout.match(/vopcap_[a-f0-9]{6,32}_[a-f0-9]{24,128}/);
  if (result.status !== 0 || !match) {
    const tail = redact((stderr || stdout).trim().slice(-300));
    fail(`could not mint operator seat token via vant guest seat${tail ? `: ${tail}` : ""}`);
  }
  return match[0];
}

async function preToken(page, prefix, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const token = await page.evaluate((wantedPrefix) => {
      const pres = [...document.querySelectorAll("pre")];
      const hit = pres.find((p) => (p.innerText || "").trim().startsWith(wantedPrefix));
      return hit ? (hit.innerText || "").trim() : null;
    }, prefix);
    if (token) return token;
    await sleep(200);
  }
  fail(`no ${prefix} code appeared on the page`);
}

async function hideShownTokenIfAny(page) {
  const hidden = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll("button")];
    const btn = buttons.find((b) => /I copied it/i.test((b.innerText || "").trim()))
      || buttons.find((b) => /hide forever/i.test((b.innerText || "").trim()));
    if (!btn) return false;
    btn.click();
    return true;
  });
  if (hidden) await sleep(250);
}

async function issueGuest(page, name) {
  const nameInput = await waitForElement(page, [
    'input[placeholder="guest name"]',
    'input[data-testid="guest-name-input"]',
  ]);
  await fillHandle(page, nameInput, name);
  await nameInput.dispose().catch(() => {});
  const issueBtn = await waitForButton(page, "guest-issue-button", ["Issue"]);
  await clickHandle(issueBtn);
  await issueBtn.dispose().catch(() => {});
  const token = await preToken(page, "vguest_");
  if (!/^vguest_[a-f0-9]+_[a-f0-9]+$/.test(token)) fail("issued guest token has an unexpected shape");
  await waitForBody(page, [name]);
  return token;
}

async function revokeGuest(page, name) {
  const clicked = await page.evaluate((guestName) => {
    const row = [...document.querySelectorAll("li")].find((li) => (li.innerText || "").includes(guestName));
    if (!row) return "no-row";
    const btn = [...row.querySelectorAll("button")].find((b) => /^revoke$/i.test((b.innerText || "").trim()));
    if (!btn) return "no-button";
    btn.click();
    return "clicked";
  }, name);
  if (clicked !== "clicked") fail(`could not click revoke for the issued guest (${clicked})`);
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const state = await page.evaluate((guestName) => {
      const row = [...document.querySelectorAll("li")].find((li) => (li.innerText || "").includes(guestName));
      if (!row) return { found: false };
      const txt = row.innerText || "";
      const buttons = [...row.querySelectorAll("button")].map((b) => (b.innerText || "").trim().toLowerCase());
      return { found: true, revoked: /revoked/i.test(txt), hasRevoke: buttons.some((b) => b === "revoke" || b === "revoking…") };
    }, name);
    if (state.found && state.revoked && !state.hasRevoke) {
      await waitForBody(page, [`Revoked ${name}`]).catch(() => "");
      return;
    }
    await sleep(200);
  }
  fail("revoked row did not change to revoked without a revoke button");
}

async function adminMcpCall(page, tool) {
  return page.evaluate(async ({ property, toolName }) => {
    try {
      const res = await fetch(`/api/mcp/exec?p=${encodeURIComponent(property)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ tool: toolName, args: {} }),
      });
      const body = await res.json().catch(() => null);
      const error = body && body.error;
      return {
        status: res.status,
        message: error && typeof error === "object" ? String(error.message || "") : String(error || ""),
        reasonCode: error && typeof error === "object" ? (error.reasonCode || error.data?.code || null) : null,
      };
    } catch (error) {
      return { status: 0, message: String(error && error.message ? error.message : error), reasonCode: null };
    }
  }, { property: PROPERTY, toolName: tool });
}

async function nodePostSeat(page, seatToken) {
  const cookies = await page.cookies();
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  let res;
  try {
    res = await fetch(urlFor(`/api/session?p=${encodeURIComponent(PROPERTY)}`), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      body: JSON.stringify({ token: seatToken, seat: "operator" }),
    });
  } catch (error) {
    fail(`could not reach /api/session from Node: ${error && error.message ? error.message : error}`);
  }
  const body = await res.json().catch(() => null);
  return { status: res.status, body, setCookie: res.headers.get("set-cookie") };
}

async function main() {
  let browser;
  let launched = false;
  let adminCtx;
  let viewerCtx;
  let adminPage;
  let viewerPage;
  try {
    if (process.env.WALK_BROWSER_WS) {
      browser = await puppeteer.connect({
        browserWSEndpoint: process.env.WALK_BROWSER_WS,
        defaultViewport: { width: 1280, height: 900 },
      });
    } else {
      const executablePath = process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
      if (!executablePath) {
        fail("set CHROME_PATH/PUPPETEER_EXECUTABLE_PATH for a local browser or WALK_BROWSER_WS for a remote browser");
      }
      if (!existsSync(executablePath)) {
        fail(`browser executable not found at ${executablePath}`);
      }
      browser = await puppeteer.launch({
        executablePath,
        headless: process.env.WALK_HEADED === "1" ? false : true,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });
      launched = true;
    }

    adminCtx = await createContext(browser);
    adminPage = await newWalkPage(adminCtx);
    viewerCtx = await createContext(browser);
    viewerPage = await newWalkPage(viewerCtx);

    await step("admin sign-in", async () =>
      ensureIdentity(adminPage, "admin", { cookie: ADMIN_COOKIE, email: ADMIN_EMAIL }));

    let operatorToken = "";
    await step("mint operator seat token", async () => {
      operatorToken = await mintOperatorToken();
      return "short-lived vopcap_ token";
    });

    await step("bind operator seat through Settings UI", async () => {
      await openRoute(adminPage, "/settings");
      const input = await waitForElement(adminPage, [
        'input[data-testid="operator-token-input"]',
        '[data-testid="operator-token-input"] input',
        'input[placeholder^="vopcap"]',
        'input[placeholder*="operator key"]',
      ]);
      await fillHandle(adminPage, input, operatorToken);
      await input.dispose().catch(() => {});
      const bindBtn = await waitForButton(adminPage, "operator-bind-button", ["Bind operator seat"]);
      await clickHandle(bindBtn);
      await bindBtn.dispose().catch(() => {});
      const session = await waitForSession(adminPage, (s) => s.role === "admin" && s.operator === true);
      if (session.bound !== true) fail("operator bind did not report a bound seat");
      await waitForBody(adminPage, [
        /Active seat:\s*operator/i,
        /Operator seat active for pod/i,
      ]);
      return "Settings bound the short-lived operator seat";
    });

    const stamp = Date.now().toString(36);
    const revokeName = `walk-keyed-revoke-${stamp}`;
    const seatName = `walk-keyed-seat-${stamp}`;
    let guestToken = "";

    await step("issue guests through /guests UI", async () => {
      await openRoute(adminPage, "/guests");
      await waitForElement(adminPage, ['input[placeholder="guest name"]']);
      await issueGuest(adminPage, revokeName);
      await hideShownTokenIfAny(adminPage);
      guestToken = await issueGuest(adminPage, seatName);
      await hideShownTokenIfAny(adminPage);
      await waitForBody(adminPage, [revokeName, seatName, /ROSTER \(\d+ IDENTIT/i]);
      return "issued revoke guest and active guest; roster refreshed";
    });

    await step("revoke guest through /guests UI", async () => {
      await revokeGuest(adminPage, revokeName);
      return "row shows revoked and has no revoke button";
    });

    await step("mint pairing voucher through /pairing UI", async () => {
      await openRoute(adminPage, "/pairing");
      const mintBtn = await waitForButton(adminPage, "pairing-mint-button", ["Mint pairing voucher"]);
      await clickHandle(mintBtn);
      await mintBtn.dispose().catch(() => {});
      const voucher = await preToken(adminPage, "vhpair-");
      if (!/^vhpair-[A-Za-z0-9-]{6,49}$/.test(voucher)) fail("minted voucher has an unexpected shape");
      await waitForBody(adminPage, [/SHOWN ONCE/i, /Open redeem deep link/i, /Scanning this QR/i]);
      const hasQr = await adminPage.evaluate(() => document.querySelectorAll("canvas, svg").length > 0);
      if (!hasQr) fail("voucher panel shows no QR canvas/svg");
      return "voucher shown once with deep link and QR";
    });

    await step("switch back to guest seat through Settings UI", async () => {
      if (!guestToken) fail("no active guest token captured");
      await openRoute(adminPage, "/settings");
      const guestInput = await waitForElement(adminPage, [
        'input[data-testid="guest-token-input"]',
        '[data-testid="guest-token-input"] input',
        'input[placeholder="vguest_..."]',
      ]);
      await fillHandle(adminPage, guestInput, guestToken);
      await guestInput.dispose().catch(() => {});
      const bindBtn = await waitForButton(adminPage, "guest-bind-button", ["Bind guest seat", "Bind identity"]);
      await clickHandle(bindBtn);
      await bindBtn.dispose().catch(() => {});
      const session = await waitForSession(adminPage, (s) => s.role === "admin" && s.bound === true && s.operator === false);
      if (session.operator !== false) fail("operator seat stayed active after guest bind");
      await waitForBody(adminPage, [/Active seat:\s*guest/i, /No operator seat bound for pod/i]);
      const call = await adminMcpCall(adminPage, "guest_list");
      if (call.status !== 403) fail(`admin guest_list with guest seat returned HTTP ${call.status}, expected 403`);
      if (!/admin-only|E_GUEST_ADMIN|manage guests/i.test(call.message) && call.reasonCode !== "E_GUEST_ADMIN") {
        fail("guest-seat admin call did not carry the guest-management refusal");
      }
      return "operator cleared, guest bound, admin call refused 403";
    });

    await step("viewer refusal live", async () => {
      await ensureIdentity(viewerPage, "viewer", { cookie: VIEWER_COOKIE, email: VIEWER_EMAIL });
      const session = await probeSession(viewerPage);
      if (session.status !== 200 || !session.body || session.body.role !== "viewer") {
        fail(`viewer session probe failed (HTTP ${session.status})`);
      }
      const probe = await nodePostSeat(viewerPage, "probe-not-a-guest-key");
      if (probe.status !== 403) fail(`viewer operator bind returned HTTP ${probe.status}, expected 403`);
      if (!probe.body || probe.body.error !== "E_FORBIDDEN") fail("viewer operator bind was not E_FORBIDDEN");
      if (probe.setCookie) fail("viewer operator refusal set a cookie");
      const users = await viewerPage.evaluate(async () => {
        const res = await fetch("/api/users", { credentials: "include" });
        const body = await res.json().catch(() => null);
        return { status: res.status, error: body && body.error ? body.error : null };
      });
      if (users.status !== 403 || users.error !== "E_FORBIDDEN") {
        fail(`viewer /api/users returned HTTP ${users.status}, expected 403 E_FORBIDDEN`);
      }
      await openRoute(viewerPage, "/settings");
      await waitForBody(viewerPage, [/Pod seat/i, /Connect your pod/i]);
      const hidden = await viewerPage.evaluate(() => {
        const inputs = [...document.querySelectorAll("input")].some((input) => {
          const testId = input.getAttribute("data-testid") || "";
          const ph = input.getAttribute("placeholder") || "";
          return testId === "operator-token-input" || /^vopcap/i.test(ph);
        });
        const button = [...document.querySelectorAll("button")].some((b) =>
          /bind operator seat/i.test((b.innerText || "").trim()));
        return { inputs, button };
      });
      if (hidden.inputs) fail("viewer Settings still shows an operator token input");
      if (hidden.button) fail("viewer Settings still shows the bind-operator-seat button");
      return "viewer refused with 403 E_FORBIDDEN and no cookie; operator UI hidden";
    });

    console.log(`\nSUMMARY: ${results.filter((r) => r.ok).length}/${results.length} steps passed`);
    return 0;
  } catch (error) {
    if (!results.some((r) => r.step === currentStep && !r.ok)) markFail(currentStep, error);
    console.log(`\nSUMMARY: FAIL at step "${currentStep}" (${results.filter((r) => r.ok).length}/${results.length} passed)`);
    return 1;
  } finally {
    if (adminPage) await adminPage.close().catch(() => {});
    if (viewerPage) await viewerPage.close().catch(() => {});
    if (adminCtx) await adminCtx.close().catch(() => {});
    if (viewerCtx) await viewerCtx.close().catch(() => {});
    if (browser) {
      if (launched) await browser.close().catch(() => {});
      else await browser.disconnect().catch(() => {});
    }
  }
}

const code = await main();
process.exit(code);
