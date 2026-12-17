import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The relay README is the DEPLOY FACE: an operator reads the route table and
 * the gate header there and configures Pages against it. It had drifted a full
 * contract generation (it taught the retired r/1 face: `POST /api/r/exec`,
 * `x-relay-gate`, caps `r/1`) while the deploy serves `POST /api/r/relay` with
 * `X-Signature-256` and caps `r/2`. A stale deploy face is a defect: the reader
 * cannot make the relay answer.
 *
 * These pins derive every fact from the code and fail when the prose drifts:
 *   1. the surface table lists EXACTLY the routes the functions mount;
 *   2. the gate header is the contract's header, and no retired header or
 *      route is taught;
 *   3. the advertised caps version is the vendored contract's version;
 *   4. every "parity block N" reference names a pin that exists in
 *      tests/relay-parity.test.js (a citation to a deleted block is a claim
 *      with no evidence);
 *   5. the "no credential identifiers in the runtime path" claim is MEASURED
 *      here, not asserted in prose.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = join(HERE, "..");
const REPO = join(APP, "..", "..");
const README = readFileSync(join(APP, "README.md"), "utf8");
const VENDORED = readFileSync(join(APP, "functions", "lib", "relay-contract.cjs"), "utf8");
const PARITY = readFileSync(join(REPO, "tests", "relay-parity.test.js"), "utf8");

/** Every route the functions actually mount, derived from the handler exports. */
function mountedRoutes(): string[] {
    const dir = join(APP, "functions", "api", "r");
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        if (!name.endsWith(".ts")) continue;
        const src = readFileSync(join(dir, name), "utf8");
        for (const m of src.matchAll(/export const onRequest(Get|Post|Put|Delete|Patch)\b/g)) {
            out.push(`${m[1].toUpperCase()} /api/r/${name.replace(/\.ts$/, "")}`);
        }
    }
    return out.sort();
}

/** Routes the README's surface table teaches (`| \`METHOD /path\` | ...`). */
function taughtRoutes(): string[] {
    const out: string[] = [];
    for (const line of README.split("\n")) {
        const m = /^\|\s*`(GET|POST|PUT|DELETE|PATCH) (\/api\/r\/[^\s`?]+)/.exec(line);
        if (m) out.push(`${m[1]} ${m[2]}`);
    }
    return out.sort();
}

function contractConstant(name: string): string | null {
    const m = new RegExp("const " + name + "\\s*=\\s*'([^']+)'").exec(VENDORED);
    return m ? m[1] : null;
}

function filesUnder(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) out.push(...filesUnder(full));
        else if (name.endsWith(".ts") || name.endsWith(".cjs")) out.push(full);
    }
    return out;
}

describe("the relay README is the deploy face, so it is graded against the code", () => {
    it("teaches exactly the routes the functions mount", () => {
        expect(taughtRoutes()).toEqual(mountedRoutes());
        expect(mountedRoutes()).toContain("POST /api/r/relay");
        expect(mountedRoutes()).toContain("GET /api/r/capabilities");
        expect(mountedRoutes()).toContain("GET /api/r/events");
    });

    it("names the contract's gate header and no retired one", () => {
        const header = contractConstant("SIGNATURE_HEADER");
        expect(header).toBe("X-Signature-256");
        expect(README).toContain(header!);
        expect(README).not.toMatch(/x-relay-gate/i);
        expect(README).not.toMatch(/\/api\/r\/exec/);
    });

    it("advertises the caps version the vendored contract answers with", () => {
        const caps = contractConstant("CAPS_VERSION");
        expect(caps).toBe("r/2");
        expect(README).toContain("caps `" + caps + "`");
        expect(README).not.toMatch(/caps `r\/1`/);
    });

    it("cites only parity blocks that exist (a dead citation is not evidence)", () => {
        const cited = [...README.matchAll(/block (\d+)/g)].map((m) => m[1]);
        for (const n of cited) {
            expect(PARITY).toContain("'" + n + "a.");
        }
    });

    it("the 'no credential identifiers' claim is true of the runtime path (control: it held before too)", () => {
        const runtime = filesUnder(join(APP, "functions", "api"));
        expect(runtime.length).toBeGreaterThan(0);
        const forbidden = /\b(session|cookie|bearer|channelKey|apiKey)\b/i;
        const bindings = /\b(KV|R2|D1)\b/;
        for (const file of runtime) {
            const src = readFileSync(file, "utf8");
            expect(src, file + " names a credential identifier").not.toMatch(forbidden);
            expect(src, file + " names a store binding").not.toMatch(bindings);
        }
        expect(README).toMatch(/zero credential identifiers/);
    });
});
