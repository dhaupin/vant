/**
 * VANT Version - Single source of truth (v0.8.6)
 * WITH EVENT EMISSIONS - version reads emit globally
 *
 * THE LAW (owner ruling, 2026-12-04): package.json is the ONE version, and
 * every living surface either DERIVES from it or is GATED by
 * `npm run version:check` (tests/version.test.js, its own CI step). The version
 * holds at 0.8.6 while the tree stabilises; a bump is one edit plus whatever
 * the gate names.
 *
 * DERIVED (nothing to update by hand):
 * - this module, lib/config.js, bin/vant.js - they read package.json
 * - web/home's version surfaces - scripts/gen-stats.mjs writes
 *   src/generated/stats.json (hero + json-LD); pages/AppLayout.jsx takes the
 *   og:* head meta from it
 * - the docker image label and VANT_VERSION env - the Dockerfile ARG is the
 *   claim, the label/env expand from it
 * - the /changelog site data - web/home/scripts/parse-changelog.mjs, gated by
 *   `npm run lint:changelog` (byte-compare)
 *
 * GATED hand-copies (a drift FAILS `npm run version:check`, naming the file):
 * - Dockerfile `ARG VERSION=`
 * - docker-compose.yml `VANT_VERSION=`
 * - config.example.ini `VANT_VERSION=` - bin/setup.js and bin/init.js derive
 *   that value, so the example is the only hand-kept copy of it. It sat at
 *   v0.8.4 for two releases before a hand pass found it, which is why it is
 *   read now.
 * - any OTHER committed config file (.ini/.yml/.yaml/.toml/.env/Dockerfile)
 *   carrying a literal `VANT_VERSION=` - refused by the shape guard in the same
 *   leg, so a new hand copy cannot land ungated even when its value happens to
 *   be right. `config.ini` is the one exception by shape: a setup writes it per
 *   machine, it is gitignored, and it cannot drift for anyone else.
 * - .github/workflows/release.yml `MANUAL_FIRST_VERSION:` - it decides whether
 *   the publish gate exempts a cut, so a stale copy exempts the wrong version
 * - web/home/src/pages/Terms.jsx ("Last meaningful update: vX.Y.Z") - the one
 *   hand-edited version string in the site
 * - models/public/vant/meta.json - it ships in the tarball
 * - README/AGENTS/CLAUDE "Status:" lines or shield badge pins, openapi.yaml
 *   info.version when one appears
 *
 * LAWFUL DATED CONVENTION (not scanned, by ruling):
 * - docs frontmatter `version:` and lib/bin module headers `(v0.8.6)` - era
 *   dating, not a claim about what is installed
 * - CHANGELOG era rows and pass titles
 * - models/public/vant/_succession.json - its version is the succession-ledger
 *   FORMAT contract, not package truth
 * - web/* components' own versions (vant-home etc.) - the one-way boundary
 */

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}
module.exports = require('../package.json').version;
