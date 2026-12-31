# Direct-run posture and app deps: what the code still owes

Round 431 (docs lane, 2026-12-31). The docs side of this round is fixed on the branch. This page lists the places where the CODE, not the words, is the half that disagrees, so each can be picked up by its owning lane. Every row has the command and the two answers measured on `axolotl` at the round's base.

## Fixed on the branch (for context, not a mismatch)

- **A gate refusal now carries its own reason.** `gate.refusalDetail(verdict)` is appended to the hand-rolled refusal in 14 modules, so the strict posture's refusal reads `Write permission required for succession operations (sandbox not configured: default deny requires an explicitly configured sandbox for canWrite (set VANT_GATE_STRICT=0 for the legacy allow-with-advisory posture))` instead of a sentence with no cause. A configured denial and the legacy posture are byte-identical to before.
- **Six suites pin their own world.** `backbone-wiring`, `event-observability`, `redos-guard`, `search-hybrid-fusion`, `bulkhead-wiring` require `tests/scratch-brain.js` (brain AND posture in one line); `audit-round12-memory` sets the posture it assumes, because it owns a temp tree and deletes `VANT_BRAIN` on purpose.
- **Every frontend check refuses a missing install.** `scripts/require-app-deps.js` runs in front of `typecheck`, `test` and `build` in `web/dashboard`, `web/relay`, `web/home`, and in front of `prestruct build` in the root `build:home` chain.

## 1. `lib/server.js` gates on the static verdict, not the shared gate

`_checkRead` (line 157) and `_checkWrite` (line 164) ask `sandbox.canRead()` / `sandbox.canWrite()` - the STATIC capabilities - instead of `gate.checkCapability`. The server therefore answers a different question than every other surface, in both directions, and its refusal has no verdict to pass to `gate.refusalDetail`, so the operator gets `Write permission required` with no cause.

```bash
node -e "const s=require('./lib/sandbox').defaultSandbox; console.log('static', s.canRead(), s.canWrite()); const g=require('./lib/gate'); console.log('gate(strict)', g.checkCapability('canRead',{scope:'server'}).allowed, g.checkCapability('canWrite',{scope:'server'}).allowed)"
VANT_GATE_STRICT=0 node -e "const g=require('./lib/gate'); console.log('gate(legacy)', g.checkCapability('canRead',{scope:'server'}).allowed, g.checkCapability('canWrite',{scope:'server'}).allowed)"
```

Measured: static `canRead=true canWrite=false`; gate strict `false false`; gate legacy `true true`.

Consequence: `_checkWrite()` (line 1593, the mkdir path for a missing root) throws on a default install whatever the posture says, while `_checkRead()` (every `serve()`) allows what the strict posture denies.

Owner: doors/security lane. The fix is the r10 shape already applied elsewhere: route both through `gate.checkCapability` and append `gate.refusalDetail(verdict)`.

## 2. `lib/storage/island.js` reports a name refusal as a capability refusal

`getResult` (line ~134) throws `Read permission required` / `STORAGE_READ_DENIED` when the store resolved the NAME as denied. Nothing in the message names the name or the real cause, so a client cannot tell a traversal refusal from a missing capability.

```bash
node -e "const {IslandStorage}=require('./lib/storage/island'); const s=new IslandStorage({root:'models/private/vant/islands'}); console.log(JSON.stringify(s.stateOf('../../x'))); try{s.getResult('../../x')}catch(e){console.log('THROWN', e.code, '|', e.message)}"
```

Measured: `stateOf` answers `{"state":"denied","reason":"STORAGE_READ_DENIED"}`; `getResult` throws `STORAGE_READ_DENIED | Read permission required`.

Owner: storage lane. A name refusal deserves its own code (`SECURITY_PATH_TRAVERSAL` is already used two lines below for the write half) and a message that names the name.

## 3. `docs/` has dependencies but no local entry point to guard

`docs/package.json` declares `freestruct` and `pagefind` and no scripts, so there is nothing local to put a preflight in front of. The docs build is the external freestruct lane (`.github/workflows/docs.yml` pins it by SHA), which installs its own deps.

Measured: `ls docs/node_modules` absent, `docs/package.json` `scripts: {}`.

Owner: docs lane. Either add the two script rows (`build`, `serve`) and guard them, or state in `docs/README` that the lane is the only supported build.

## 4. Root install is the same trap one level up (not fixed)

A bare checkout without the ROOT `npm ci` makes the suites that import optional dependencies fail with `Cannot find module`, which reads as broken code: `cli-smoke`, `mcp`, `packs-host-loader`, `synmergia-adapter`, `fresh-dir-routing`.

```bash
mv node_modules /tmp/nm && node tests/cli-smoke.test.js; mv /tmp/nm node_modules
```

Owner: test harness lane. The root install is the documented first step, so this may be a doc note rather than a guard; a guard would belong in `tests/run-all.js` (refuse the wall when `node_modules` is absent, naming `npm ci`).

## 5. Checked and left alone

Eight suites require a gated lib module and declare no posture: `audit-round21-exports`, `audit-round55-vafobject`, `audit-round57-vafrequired`, `bin-truthfulness`, `carriers-lanes`, `security-defaults`, `stego-interop`, `wave-v20-error-messages`. Each was run bare (no `VANT_BRAIN`, no `VANT_GATE_STRICT`): all exit 0 and none writes the operator tree, so they need no declaration. Recorded so the next pass does not re-measure them.
