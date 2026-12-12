#!/usr/bin/env node
/**
 * Fault-injection child runner (vant#650).
 *
 * tests/fault-injection.test.js spawns this file once per scenario, so each
 * fault meets a FRESH require cache and a FRESH temp cwd. Nothing here is
 * imported by the parent: the parent reads one `##{json}` line per run.
 *
 * HOW TO ADD A FAULT FOR A NEW MODULE
 * -----------------------------------
 * 1. Pick a seam the child can reach without root: a path a writer must use (a
 *    file where a directory is expected, ENOSPC/EIO from a module-level fs
 *    stub), an injected clock source, or a stubbed `dns.lookup`.
 * 2. Add a mode function to MODES. It returns a plain object; it prints nothing.
 * 3. Add a CONTROL arm: the same call with `inject === false` must SUCCEED and
 *    answer the good value. A harness that always fails cannot then pass.
 * 4. State the honest verdict in the parent pin: typed refusal, previous state
 *    intact, no silent success. A defect you find is pinned as its CURRENT
 *    behaviour and named a FINDING. This file never fixes product code.
 *
 * The fs stub below is deliberately narrow: it matches one path shape and
 * throws the error code a real disk would throw. Everything else in the process
 * keeps the real `fs`, so the failure is attributable to the seam under test.
 *
 * Run: node tests/_fault.js <mode> <inject|clean>   (the parent does this)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const STATE_FILE = 'state/fault-probe.json';

function out(value) {
    process.stdout.write('##' + JSON.stringify(value) + '\n');
}

function brain() {
    return process.env.VANT_BRAIN || 'vant';
}

function statePath() {
    return path.join(process.cwd(), 'models', 'private', brain(), STATE_FILE);
}

function ledgerPath() {
    return path.join(process.cwd(), 'models', 'private', brain(), '.audit.json');
}

/**
 * Replace ONE fs method with a stub that throws `code` when `match(target)` is
 * true, and calls the original otherwise. Returns the undo function.
 */
function stubFs(method, match, code) {
    const original = fs[method];
    // renameSync takes (temp, target): the FILE THAT MUST NOT APPEAR is the
    // second argument. Every other method takes its path first.
    fs[method] = function (...args) {
        const candidate = method === 'renameSync' ? args[1] : args[0];
        const target = typeof candidate === 'string' ? candidate : '';
        if (target && match(target)) {
            const err = new Error(code + ': injected fault (fault-injection harness) on ' + path.basename(target));
            err.code = code;
            err.errno = code === 'ENOSPC' ? -28 : -5;
            err.syscall = method;
            throw err;
        }
        return original.apply(fs, args);
    };
    return () => { fs[method] = original; };
}

/** The name the storage chain writes before its rename: `<target>.<uuid>`. */
function isTempOf(target) {
    return (candidate) => candidate !== target && candidate.startsWith(target + '.');
}

const MODES = {
    /**
     * Harness self-check: the stub matches ONE path shape and leaves every
     * other write in the same child alone. A stub that broke every write would
     * make any fault look like a clean catch.
     */
    stubScope() {
        const dir = path.join(process.cwd(), 'models', 'scratch');
        fs.mkdirSync(dir, { recursive: true });
        const hit = path.join(dir, 'scope-hit.tmp');
        const miss = path.join(dir, 'scope-miss.txt');
        let hitErr = null;
        const undo = stubFs('writeFileSync', (t) => t === hit, 'ENOSPC');
        try {
            fs.writeFileSync(hit, 'x');
        } catch (e) {
            hitErr = { code: e && e.code };
        } finally {
            undo();
        }
        let missWrote = 'missing';
        try {
            fs.writeFileSync(miss, 'y');
            missWrote = 'written';
        } catch (e) {
            missWrote = 'threw ' + (e && e.code);
        }
        return { hit: hitErr, miss: missWrote, hitExists: fs.existsSync(hit) };
    },

    /** #1 ENOSPC on a state write: the previous good file must survive intact. */
    async stateWrite(inject) {
        const ss = require(path.join(ROOT, 'lib', 'state-store'));
        const seeded = ss.persist({ moduleName: 'FaultProbe', stateFile: STATE_FILE, data: { rows: ['good'] } });
        const file = statePath();
        const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
        let undo = () => {};
        let plain = null;
        let merged = null;
        try {
            if (inject) undo = stubFs('writeFileSync', isTempOf(file), 'ENOSPC');
            plain = ss.persist({ moduleName: 'FaultProbe', stateFile: STATE_FILE, data: { rows: ['new'] } });
            merged = await ss.persistMergedResult({
                moduleName: 'FaultProbe',
                stateFile: STATE_FILE,
                merge: () => {},
                serialize: () => ({ rows: ['new'] })
            });
        } finally {
            undo();
        }
        const after = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
        let afterRows = null;
        try { afterRows = JSON.parse(after).rows; } catch (e) { afterRows = 'unparseable'; }
        return {
            seeded,
            hadFile: !!before,
            plain,
            merged: merged && { ok: merged.ok, reason: merged.reason, detail: String(merged.detail || '').slice(0, 160) },
            afterRows,
            sameBytes: before === after
        };
    },

    /** #2 EIO on a state read: refuse, never answer "fresh install". */
    hydrateRead(inject) {
        const ss = require(path.join(ROOT, 'lib', 'state-store'));
        ss.persist({ moduleName: 'FaultProbe', stateFile: STATE_FILE, data: { rows: ['good'] } });
        const file = statePath();
        let applied = null;
        let threw = null;
        let result = null;
        let undo = () => {};
        try {
            if (inject) undo = stubFs('readFileSync', (t) => t === file, 'EIO');
            result = ss.hydrate({ moduleName: 'FaultProbe', stateFile: STATE_FILE, apply: (d) => { applied = d.rows; } });
        } catch (e) {
            threw = {
                code: e && e.code,
                name: e && e.constructor && e.constructor.name,
                isVant: !!(e && e.code && /^E_[A-Z_]+$/.test(e.code)),
                message: String(e && e.message).slice(0, 160)
            };
        } finally {
            undo();
        }
        return { fileExists: fs.existsSync(file), threw, result, applied };
    },

    /** #3 EIO on the rename: no truncated FINAL file, and no stranded temp. */
    partialWrite(inject) {
        const primitives = require(path.join(ROOT, 'lib', 'primitives'));
        const dir = path.join(process.cwd(), 'models', 'scratch');
        const target = path.join(dir, 'target.json');
        primitives.atomicWriteFile(target, 'OLD');
        let threw = null;
        let undo = () => {};
        try {
            if (inject) undo = stubFs('renameSync', (t) => t === target, 'EIO');
            primitives.atomicWriteFile(target, 'NEW');
        } catch (e) {
            threw = { code: e && e.code, name: e && e.constructor && e.constructor.name };
        } finally {
            undo();
        }
        const files = fs.readdirSync(dir);
        const finalBytes = fs.readFileSync(target, 'utf8');
        // A leftover `.target.json.<uuid>.tmp` is the DOCUMENTED shape of a crash
        // stranded temp (complete payload, hidden name, swept by `vant clean`).
        // The partial-file check is narrower and is what matters: no file an
        // operator could read as the state may hold the new payload, and the
        // final name must still hold the old bytes.
        const tempShape = /^\.target\.json\.[0-9a-f-]{36}\.tmp$/;
        const temps = files.filter((f) => tempShape.test(f));
        const other = files.filter((f) => f !== 'target.json' && !tempShape.test(f));
        const partials = other
            .map((f) => ({ name: f, bytes: fs.readFileSync(path.join(dir, f), 'utf8') }))
            .filter((f) => f.bytes === 'NEW');
        const tempPayloads = temps.map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
        return {
            threw,
            finalBytes,
            tempFiles: temps.length,
            otherFiles: other,
            partials: partials.map((p) => p.name),
            tempPayloads
        };
    },

    /** #3b The storage chain must clean the temp it stranded (round 17). */
    storageWrite(inject) {
        const Storage = require(path.join(ROOT, 'lib', 'storage'));
        const basePath = path.join(process.cwd(), 'models');
        const store = new Storage.FileStorage({ basePath });
        store.write('scratch/store.json', 'OLD');
        const abs = path.join(basePath, 'scratch', 'store.json');
        let threw = null;
        let undo = () => {};
        try {
            if (inject) undo = stubFs('renameSync', (t) => t === abs, 'EIO');
            store.write('scratch/store.json', 'NEW');
        } catch (e) {
            threw = { code: e && e.code, name: e && e.constructor && e.constructor.name };
        } finally {
            undo();
        }
        const dir = path.dirname(abs);
        const leftovers = fs.readdirSync(dir).filter((f) => f !== 'store.json');
        return { threw, finalBytes: fs.readFileSync(abs, 'utf8'), leftovers, wrote: store.read('scratch/store.json') };
    },

    /** #4 ENOSPC on the audit ledger: no lost rows, no reported success. */
    auditLedger(inject) {
        const audit = require(path.join(ROOT, 'lib', 'audit'));
        audit.log('fault:one', { n: 1 });
        const file = ledgerPath();
        const before = fs.readFileSync(file, 'utf8');
        let threw = null;
        let returned = null;
        let undo = () => {};
        try {
            if (inject) undo = stubFs('writeFileSync', (t) => t.includes('.audit.json'), 'ENOSPC');
            returned = audit.log('fault:two', { n: 2 });
        } catch (e) {
            threw = {
                code: e && e.code,
                name: e && e.constructor && e.constructor.name,
                isVant: !!(e && e.code && /^E_[A-Z_]+$/.test(e.code)),
                message: String(e && e.message).slice(0, 160)
            };
        } finally {
            undo();
        }
        const after = fs.readFileSync(file, 'utf8');
        let beforeRows = null;
        let afterRows = null;
        let chainValid = null;
        try { beforeRows = JSON.parse(before).entries.length; } catch (e) { beforeRows = 'unparseable'; }
        try { afterRows = JSON.parse(after).entries.length; } catch (e) { afterRows = 'unparseable'; }
        try { chainValid = audit.verify().valid; } catch (e) { chainValid = 'threw: ' + e.message; }
        return {
            beforeRows,
            afterRows,
            hasSecond: after.includes('fault:two'),
            threw,
            returned,
            chainValid
        };
    },

    /** #5 A wall-clock step: every freshness answer refuses with a typed code. */
    clockJump(inject) {
        const clock = require(path.join(ROOT, 'lib', 'clock'));
        const guardModule = require(path.join(ROOT, 'lib', 'clock-guard'));
        const realWall = clock.nowWall;
        const realMono = clock.nowMono;
        let offset = 0;
        clock.nowWall = () => realWall() + offset;
        clock.nowMono = () => realMono();
        try {
            const guard = guardModule.createGuard({ budgetMs: 50, settleMs: 600000 });
            guard.observe(); // baseline sample
            if (inject) offset += 10000; // a 10s wall step, forwarded
            const now = realWall();
            const seen = [];
            for (const [name, fn] of [
                ['withinWindow', () => guard.withinWindow(now - 100, 5000)],
                ['isBefore', () => guard.isBefore(now + 60000)]
            ]) {
                try {
                    seen.push({ name, answered: fn(), refused: null });
                } catch (e) {
                    seen.push({ name, answered: null, refused: { code: e && e.code, isVant: !!(e && e.code && /^E_[A-Z_]+$/.test(e.code)) } });
                }
            }
            const stats = guard.stats();
            return { offset, seen, jumps: stats.jumps, trusted: stats.trusted, direction: stats.lastDirection };
        } finally {
            clock.nowWall = realWall;
            clock.nowMono = realMono;
        }
    },

    /**
     * #6b A DNS-server failure must not open the SSRF wall: the dial's own
     * lookup still refuses the internal address it was handed.
     */
    dnsWall() {
        const net = require(path.join(ROOT, 'lib', 'network'));
        const dns = require('dns');
        const host = 'fault-wall.test';
        const originals = { resolve4: dns.resolve4, resolve6: dns.resolve6, lookup: dns.lookup };
        const refuseResolve = (name, cb) => cb(Object.assign(new Error('queryA ENOTFOUND ' + name), { code: 'ENOTFOUND' }));
        dns.resolve4 = (name, cb) => refuseResolve(name, cb);
        dns.resolve6 = (name, cb) => refuseResolve(name, cb);
        dns.lookup = (name, opts, cb) => {
            if (typeof opts === 'function') { cb = opts; opts = {}; }
            if (opts && opts.all) return cb(null, [{ address: '127.0.0.1', family: 4 }]);
            return cb(null, '127.0.0.1', 4);
        };
        return net.fetch('http://' + host + ':9/', { timeout: 3000, system: true, cache: false })
            .then((body) => ({ answered: String(body).slice(0, 80), refused: null }))
            .catch((e) => ({
                answered: null,
                refused: {
                    code: e && e.code,
                    reason: e && e.reason,
                    isVant: !!(e && e.code && /^E_[A-Z_]+$/.test(e.code)),
                    message: String(e && e.message).slice(0, 160)
                }
            }))
            .finally(() => {
                dns.resolve4 = originals.resolve4;
                dns.resolve6 = originals.resolve6;
                dns.lookup = originals.lookup;
            });
    },

    /** #6 DNS failure mid-fetch: an allowlisted host that cannot resolve. */
    dnsFetch(inject) {
        const net = require(path.join(ROOT, 'lib', 'network'));
        const dns = require('dns');
        const host = 'fault-probe.test';
        return new Promise((resolve) => {
            const server = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
            server.listen(0, '127.0.0.1', async () => {
                const port = server.address().port;
                const original = dns.lookup;
                let answered = null;
                let refused = null;
                dns.lookup = (name, opts, cb) => {
                    if (typeof opts === 'function') { cb = opts; opts = {}; }
                    if (inject) {
                        const err = Object.assign(new Error('getaddrinfo ENOTFOUND ' + name), { code: 'ENOTFOUND', syscall: 'getaddrinfo' });
                        return cb(err);
                    }
                    // Node's agent asks with { all: true } on modern versions and
                    // then reads an ARRAY of { address, family }; answering a bare
                    // string made the request fail its own address check.
                    if (opts && opts.all) return cb(null, [{ address: '127.0.0.1', family: 4 }]);
                    return cb(null, '127.0.0.1', 4);
                };
                try {
                    net.setAllowedDomains([host]);
                    answered = await net.fetch('http://' + host + ':' + port + '/', { timeout: 4000, system: true, cache: false });
                } catch (e) {
                    refused = {
                        code: e && e.code,
                        name: e && e.constructor && e.constructor.name,
                        isVant: !!(e && e.code && /^E_[A-Z_]+$/.test(e.code)),
                        message: String(e && e.message).slice(0, 160)
                    };
                } finally {
                    dns.lookup = original;
                    server.close();
                }
                resolve({ port, answered, refused });
            });
        });
    }
};

async function main() {
    const mode = process.argv[2];
    const inject = process.argv[3] === 'inject';
    const fn = MODES[mode];
    if (!fn) { out({ error: 'unknown mode: ' + mode }); return; }
    try {
        out(await fn(inject));
    } catch (e) {
        out({ harnessError: String(e && e.stack || e).slice(0, 400) });
    }
}

main();
