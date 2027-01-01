#!/usr/bin/env bash
# The release rehearsal: the documented release path, run once, from a clean
# directory outside any checkout, against the tarball THIS tree packs.
#
# It is read-only: it never tags, publishes, promotes or edits a sheet. When a
# sheet number disagrees with the tarball it prints the two numbers and a
# ready-to-paste row, then exits 1 - the sheet is the claim and the tarball is
# the measurement.
#
# Page: docs/operations/release-rehearsal.md
#
#   scripts/release-rehearsal.sh                  # full run, temp work dir
#   scripts/release-rehearsal.sh --head <sha>     # name the head in the report
#   scripts/release-rehearsal.sh --only sheets    # one step (also the test seam)
#   scripts/release-rehearsal.sh --keep           # leave the work dir behind
#   scripts/release-rehearsal.sh --tarball <tgz>  # rehearse a given artifact
#
# Exit codes: 0 every step passed, 1 the first failing step (named, with its
# failing sentence), 2 usage.
set -uo pipefail

VERSION_OF_SCRIPT="1"
SCRIPT_TREE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
TREE="$SCRIPT_TREE"

# ---------------------------------------------------------------- expectations
# The documented fresh-install posture (measured on the 0.8.6 artifact). These
# are the numbers a release is graded against; a change here is a decision, and
# the failure message names the delta so the decision is visible.
EXPECT_CHECKS=17
# 4 since `93aabfc1` (T1281-VANT-VYW3K) opened the shipped-stone credentials row;
# 3 was the count before that lane. A stated gap is a measurement, so a new one
# moves this number deliberately rather than being absorbed by a loose match.
EXPECT_GAPS=4
EXPECT_WARN_AFTER_INIT="audit-anchor auth-door brain-history memory-strict"
# A stranger's first run on the artifact: the only warnings a newcomer's own
# install may print, and the brain count the code predicts after boot.
EXPECT_FIRST_RUN_WARNS="backup sandbox"
# Measured on the installed artifact: boot creates ONE private brain (`vant`)
# and no public tree at all - the OS template is read from inside the package,
# not written into the operator's models/.
EXPECT_FIRST_RUN_PRIVATE=1
EXPECT_FIRST_RUN_PUBLIC=0
EXPECT_VERSION="unknown"
OWNER_SHEET=""
RC_SHEET=""

STEPS="preflight pack sheets install doctor-before-init init doctor-after-init health qc test-all dashboard fresh-install fresh-install-restore"

# ----------------------------------------------------------------------- usage
usage() {
    cat <<'USAGE'
The release rehearsal: the documented release path against the packed tarball.

Usage: scripts/release-rehearsal.sh [options]

Options:
  --head <sha>        Name the head under rehearsal in the report (default: git HEAD)
  --tree <dir>        The tree to rehearse (default: the one that owns this script)
  --tarball <tgz>     Rehearse an existing artifact instead of packing this tree
  --work-dir <dir>    Where the install and the logs go (default: a temp dir;
                      it must be outside every checkout)
  --only <steps>      Comma list of steps to run (default: all)
  --skip-dashboard    Skip the dashboard-from-tarball step
  --keep              Keep the work dir and print its path
  -h, --help          This text
  --version           The script's own version

Steps, in order:
  preflight            node/npm/git present, node meets engines.node, the tree version
  pack                 npm pack this tree: entries, packed, unpacked, sha256, version
  sheets               every release sheet number against the tarball, no tolerance
  install              install the tarball into a clean directory outside the checkout
  doctor-before-init   17 checks, the known-gaps row, and the secret warnings present
  init                 vant init --yes
  doctor-after-init    the same 17 checks, and init cleared the secret warnings
  health               vant health exits 0
  qc                   vant qc: 0 failed
  test-all             vant test-all exits 0
  dashboard            build web/dashboard from the tarball, serve it, GET / is the app
  fresh-install        a newcomer's install of the artifact: boot lands in amnesia, no boot
                       stone ships, the tree stays small, /health answers, onboard refuses
                       an empty brain
  fresh-install-restore  the deliberate restore of a user-minted stone, with its own timing;
                       not in the default run

Exit: 0 every step passed; 1 the first failing step, named with its failing
sentence; 2 usage. The run never tags, publishes, promotes or edits a sheet.
USAGE
}

# ------------------------------------------------------------------- reporting
STEP_NO=0
STEP_TOTAL=0
LOG_DIR=""
WORK_DIR=""
HEAD=""
TARBALL=""
ONLY=""
KEEP=0
SKIP_DASHBOARD=0

c_ok()   { printf '  \033[32mPASS\033[0m  %s\n' "$*"; }
c_bad()  { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; }
say()    { printf '%s\n' "$*"; }
thousands() { node -e 'process.stdout.write(Number(process.argv[1]).toLocaleString("en-US"))' "$1" 2>/dev/null || printf '%s' "$1"; }

# The failing sentence: the step's own last words, stripped of colour, never a
# summary of them. A failure that cannot name itself is the defect the rehearsal
# exists to catch, so it always prints what the tool printed.
failing_sentence() {
    local log="$1"
    [ -f "$log" ] || { say "    (no output captured)"; return; }
    say "    --- what the step printed (last 25 lines of ${log##*/}) ---"
    sed -e 's/\x1b\[[0-9;]*[A-Za-z]//g' "$log" | grep -v '^[[:space:]]*$' | tail -25 | sed 's/^/    /'
    say "    ---"
}

begin_step() { STEP_NO=$((STEP_NO + 1)); STEP_NAME="$1"; STEP_LOG="$LOG_DIR/$STEP_NO-$1.log"; }
pass() { c_ok "$STEP_NAME  ($*)"; }
fail() { c_bad "$STEP_NAME  ($*)"; failing_sentence "$STEP_LOG"; exit 1; }

# -------------------------------------------------------------- environment
drop_inherited_env() {
    local dropped=() v
    while IFS= read -r v; do
        [ -n "$v" ] || continue
        dropped+=("$v")
        unset "$v"
    done < <(env | grep -oE '^VANT_[A-Z0-9_]+' || true)
    if [ "${#dropped[@]}" -gt 0 ]; then
        say "[env] dropped ${#dropped[@]} inherited VANT_* variable(s): ${dropped[*]}"
        say "      a rehearsal grades a clean install, not this shell (AGENTS: a probe owns its environment)"
    fi
}

# A work dir inside a checkout would grade the checkout's node_modules and its
# brain, not the artifact. Refuse it by containment, not by a name pattern.
assert_outside_checkout() {
    local dir="$1" top
    top="$(git -C "$TREE" rev-parse --show-toplevel 2>/dev/null || true)"
    [ -n "$top" ] || top="$TREE"
    case "$(cd "$dir" 2>/dev/null && pwd -P || echo "$dir")/" in
        "$(cd "$top" && pwd -P)/"*) say "REFUSED: work dir is inside the checkout ($top): $dir"
                                   say "         the rehearsal installs the artifact outside any checkout"
                                   exit 2 ;;
    esac
}

# ------------------------------------------------------------------- steps
step_preflight() {
    begin_step preflight
    local need
    for need in node npm git tar sha256sum curl; do
        command -v "$need" >/dev/null 2>&1 || fail "missing $need on PATH"
    done
    local node_ver major minor floor
    node_ver="$(node -p 'process.versions.node')"
    major="${node_ver%%.*}"; minor="$(printf '%s' "$node_ver" | cut -d. -f2)"
    floor="$(node -p "require('$TREE/package.json').engines.node" 2>/dev/null | grep -oE '[0-9]+\.[0-9]+' | head -1)"
    if [ -n "$floor" ]; then
        local fmaj="${floor%%.*}" fmin="${floor##*.}"
        if [ "$major" -lt "$fmaj" ] || { [ "$major" -eq "$fmaj" ] && [ "$minor" -lt "$fmin" ]; }; then
            fail "node $node_ver is below engines.node ($floor)"
        fi
    fi
    [ -n "$HEAD" ] || HEAD="$(git -C "$TREE" rev-parse --short=8 HEAD 2>/dev/null || echo unknown)"
    printf 'head %s · node %s · npm %s · version %s\n' "$HEAD" "$node_ver" "$(npm --version)" "$EXPECT_VERSION" >"$STEP_LOG"
    pass "head $HEAD, node $node_ver, version $EXPECT_VERSION"
}

step_pack() {
    begin_step pack
    if [ -n "$TARBALL" ]; then
        [ -f "$TARBALL" ] || fail "no such tarball: $TARBALL"
        TGZ="$TARBALL"
        PACK_ENTRIES="$(tar -tzf "$TGZ" | wc -l | tr -d ' ')"
        PACK_PACKED="$(wc -c <"$TGZ" | tr -d ' ')"
        PACK_UNPACKED="$(tar -tzvf "$TGZ" | awk '{s+=$3} END {print s+0}')"
        PACK_SHA="$(sha256sum "$TGZ" | cut -d' ' -f1)"
        PACK_VERSION="$(tar -xzOf "$TGZ" package/package.json | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).version" 2>/dev/null || echo unknown)"
        printf 'tarball %s\nentries %s\npacked %s\nunpacked %s\nsha256 %s\nversion %s\n' \
            "$TGZ" "$PACK_ENTRIES" "$PACK_PACKED" "$PACK_UNPACKED" "$PACK_SHA" "$PACK_VERSION" >"$STEP_LOG"
        pass "$(basename "$TGZ") given: $PACK_ENTRIES entries, $PACK_PACKED packed, sha ${PACK_SHA:0:12}"
        return 0
    fi
    local out="$WORK_DIR/pack.json"
    ( cd "$TREE" && npm pack --pack-destination "$WORK_DIR/tarball" --json ) >"$out" 2>"$STEP_LOG" \
        || fail "npm pack failed"
    node -e '
        const fs = require("fs");
        const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const r = Array.isArray(raw) ? raw[0] : Object.values(raw)[0];
        process.stdout.write([r.filename, r.entryCount, r.size, r.unpackedSize, r.version].join("\n"));
    ' "$out" >"$STEP_LOG" 2>&1 || fail "could not read npm pack --json"
    { read -r TGZ_NAME; read -r PACK_ENTRIES; read -r PACK_PACKED; read -r PACK_UNPACKED; read -r PACK_VERSION; } <"$STEP_LOG"
    TGZ="$WORK_DIR/tarball/$TGZ_NAME"
    [ -f "$TGZ" ] || fail "npm pack reported $TGZ_NAME but it is not there"
    PACK_SHA="$(sha256sum "$TGZ" | cut -d' ' -f1)"
    pass "$TGZ_NAME: $PACK_ENTRIES entries, $PACK_PACKED packed, $PACK_UNPACKED unpacked, sha ${PACK_SHA:0:12}"
}

# Every number a sheet claims about the artifact, read from the sheet.
# Prints: entries|packed|unpacked|sha|version|head
sheet_numbers_owner() {
    local sheet="$1"
    local entries packed unpacked sha version head
    entries="$(grep -oE '\*\*[0-9,]+ entries\*\*' "$sheet" | head -1 | tr -dc '0-9')"
    packed="$(grep -oE '\*\*[0-9,]+ bytes packed' "$sheet" | head -1 | tr -dc '0-9')"
    unpacked="$(grep -oE '\*\*[0-9,]+ bytes unpacked' "$sheet" | head -1 | tr -dc '0-9')"
    sha="$(grep -oE 'SHA-256 `[0-9a-f]{64}`' "$sheet" | head -1 | grep -oE '[0-9a-f]{64}')"
    version="$(grep -oE 'vant-os-[0-9]+\.[0-9]+\.[0-9]+\.tgz' "$sheet" | head -1 | sed -e 's/^vant-os-//' -e 's/\.tgz$//')"
    head="$(grep -oE 'at `[0-9a-f]{7,40}`' "$sheet" | head -1 | grep -oE '[0-9a-f]{7,40}')"
    printf '%s|%s|%s|%s|%s|%s\n' "$entries" "$packed" "$unpacked" "$sha" "$version" "$head"
}

OWNER_PARSED=""
RC_PARSED=""

# The rc sheet carries a per-head table; its LAST row is the current claim.
sheet_numbers_rc() {
    local sheet="$1"
    local row
    row="$(grep -E '^\| `[0-9a-f]{7,40}`' "$sheet" | tail -1)"
    [ -n "$row" ] || { printf '|||||\n'; return; }
    local head entries packed unpacked sha version
    head="$(printf '%s' "$row" | sed -E 's/^\| `([0-9a-f]{7,40})`.*/\1/')"
    entries="$(printf '%s' "$row" | awk -F'|' '{gsub(/[^0-9]/,"",$3); print $3}')"
    packed="$(printf '%s' "$row" | awk -F'|' '{gsub(/[^0-9]/,"",$4); print $4}')"
    unpacked="$(printf '%s' "$row" | awk -F'|' '{gsub(/[^0-9]/,"",$5); print $5}')"
    sha="$(printf '%s' "$row" | awk -F'|' '{print $6}' | grep -oE '[0-9a-f]{64}')"
    version="$(grep -oE 'vant-os-[0-9]+\.[0-9]+\.[0-9]+\.tgz' "$sheet" | head -1 | sed -e 's/^vant-os-//' -e 's/\.tgz$//')"
    printf '%s|%s|%s|%s|%s|%s\n' "$entries" "$packed" "$unpacked" "$sha" "$version" "$head"
}

# compare_sheet <label> <sheet> <parsed>
compare_sheet() {
    local label="$1" sheet="$2" parsed="$3"
    local s_entries s_packed s_unpacked s_sha s_version s_head
    IFS='|' read -r s_entries s_packed s_unpacked s_sha s_version s_head <<<"$parsed"
    local bad=0 line
    [ -n "$s_entries" ] || { say "    $label: no entry count found in $sheet"; bad=1; }
    [ -n "$s_packed" ] || { say "    $label: no packed byte count found in $sheet"; bad=1; }
    [ -n "$s_unpacked" ] || { say "    $label: no unpacked byte count found in $sheet"; bad=1; }
    [ -n "$s_sha" ] || { say "    $label: no SHA-256 found in $sheet"; bad=1; }
    [ -n "$s_version" ] || say "    $label: names no vant-os-<version>.tgz (the version is graded on the owner sheet and the tarball)"
    [ "$bad" -eq 0 ] || return 1

    if [ "$s_entries" != "$PACK_ENTRIES" ]; then
        say "    $label entries: tarball $PACK_ENTRIES, sheet $s_entries"; bad=1
    fi
    if [ "$s_packed" != "$PACK_PACKED" ]; then
        say "    $label packed bytes: tarball $PACK_PACKED, sheet $s_packed"; bad=1
    fi
    if [ "$s_unpacked" != "$PACK_UNPACKED" ]; then
        say "    $label unpacked bytes: tarball $PACK_UNPACKED, sheet $s_unpacked"; bad=1
    fi
    if [ "$s_sha" != "$PACK_SHA" ]; then
        say "    $label sha256: tarball $PACK_SHA, sheet $s_sha"; bad=1
    fi
    if [ -n "$s_version" ] && [ "$s_version" != "$PACK_VERSION" ]; then
        say "    $label version: tarball $PACK_VERSION, sheet $s_version"; bad=1
    fi
    if [ "$bad" -eq 0 ] && [ -n "$s_head" ] && [ -n "$HEAD" ] && [ "${s_head:0:8}" != "${HEAD:0:8}" ]; then
        # Context, not a gate: the numbers are a property of the tree, so a sheet
        # measured one commit back with identical bytes is still true. Printed on
        # stdout as well as recorded, because the owner should see it.
        say "    $label: numbers match; the sheet names head ${s_head}, this run is ${HEAD} (context, not a failure)"
    fi
    return "$bad"
}

step_sheets() {
    begin_step sheets
    [ "$PACK_VERSION" = "$EXPECT_VERSION" ] \
        || fail "tarball version $PACK_VERSION != tree version $EXPECT_VERSION (package.json is the single source)"
    local problems=0 parsed
    : >"$STEP_LOG"
    for pair in "owner|$OWNER_SHEET" "rc|$RC_SHEET"; do
        local label="${pair%%|*}"
        local sheet="${pair#*|}"
        [ -f "$sheet" ] || { say "    $label: sheet missing ($sheet)"; problems=1; continue; }
        if [ "$label" = "owner" ]; then parsed="$(sheet_numbers_owner "$sheet")"; else parsed="$(sheet_numbers_rc "$sheet")"; fi
        local cmp_out cmp_rc
        cmp_out="$(compare_sheet "$label" "$sheet" "$parsed" 2>&1)"
        cmp_rc=$?
        if [ -n "$cmp_out" ]; then
            say "$cmp_out"
            printf '%s\n' "$cmp_out" >>"$STEP_LOG"
        fi
        [ "$cmp_rc" -eq 0 ] || problems=1
        case "$label" in
            owner) OWNER_PARSED="$parsed" ;;
            rc) RC_PARSED="$parsed" ;;
        esac
    done

    # The two sheets must also agree with each other: a tarball that matches one
    # sheet and not the other means a hand edit, not a stale measurement.
    local o_entries o_sha r_entries r_sha
    IFS='|' read -r o_entries _ _ o_sha _ _ <<<"$OWNER_PARSED"
    IFS='|' read -r r_entries _ _ r_sha _ _ <<<"$RC_PARSED"
    if [ -n "$o_entries" ] && [ -n "$r_entries" ] && { [ "$o_entries" != "$r_entries" ] || [ "$o_sha" != "$r_sha" ]; }; then
        say "    the two sheets disagree: owner says $o_entries entries / ${o_sha:0:12}, rc table says $r_entries entries / ${r_sha:0:12}" | tee -a "$STEP_LOG"
        problems=1
    fi

    if [ "$problems" -ne 0 ]; then
        local e_n p_n u_n
        e_n="$(thousands "$PACK_ENTRIES")"; p_n="$(thousands "$PACK_PACKED")"; u_n="$(thousands "$PACK_UNPACKED")"
        say "    re-measure, then paste BOTH rows (the numbers are a property of the tree):"
        say "      - \`npm pack --pack-destination <tmp> --json\` at \`${HEAD}\`: \`vant-os-${PACK_VERSION}.tgz\`, **${e_n} entries**, **${p_n} bytes packed**, **${u_n} bytes unpacked**, SHA-256 \`${PACK_SHA}\`."
        say "      | \`${HEAD}\` | ${e_n} | ${p_n} | ${u_n} | \`${PACK_SHA}\` |"
        fail "a sheet number disagrees with the tarball (named above)"
    fi
    pass "entries $PACK_ENTRIES, packed $PACK_PACKED, unpacked $PACK_UNPACKED, sha ${PACK_SHA:0:12}, version $PACK_VERSION"
}

step_install() {
    begin_step install
    local app="$WORK_DIR/app"
    mkdir -p "$app"
    ( cd "$app" && printf '{"name":"rehearsal-app","private":true,"version":"0.0.0"}\n' >package.json \
        && npm i --no-audit --no-fund "$TGZ" ) >"$STEP_LOG" 2>&1 || fail "npm install of the tarball failed"
    local got
    got="$( cd "$app" && ./node_modules/.bin/vant --version 2>>"$STEP_LOG" )" || fail "installed vant did not run"
    printf 'vant --version: %s\n' "$got" >>"$STEP_LOG"
    [ "$got" = "$EXPECT_VERSION" ] || fail "installed vant reports $got, the tarball is $EXPECT_VERSION"
    APP="$app"
    VAN="$app/node_modules/.bin/vant"
    PKG="$app/node_modules/vant-os"
    [ -x "$VAN" ] || fail "no vant binary in the install"
    pass "vant $got installed from $(basename "$TGZ")"
}

# doctor_row <glyph> <id>: the row's text, or empty.
doctor_row() { grep -E "^  $1 $2 " "$STEP_LOG" | head -1; }
doctor_rows() { grep -cE '^  [✓!?] [a-z]' "$STEP_LOG"; }
doctor_warns() { grep -E '^  ! ' "$STEP_LOG" | awk '{print $2}' | sort | tr '\n' ' ' | sed 's/ *$//'; }

step_doctor_before_init() {
    begin_step doctor-before-init
    ( cd "$APP" && "$VAN" doctor ) >"$STEP_LOG" 2>&1
    local rc=$?
    [ "$rc" -eq 0 ] || fail "vant doctor exited $rc before init"
    local rows; rows="$(doctor_rows)"
    [ "$rows" -eq "$EXPECT_CHECKS" ] || fail "doctor ran $rows checks, expected $EXPECT_CHECKS"
    doctor_row '!' secret-file-permissions >/dev/null || fail "doctor did not warn about a missing secret file before init"
    doctor_row '✓' secret-file-permissions >/dev/null && fail "doctor already passed secret-file-permissions before init: the run cannot show init clearing it"
    grep -qE "^  ✓ known-gaps-page .*${EXPECT_GAPS} known gaps" "$STEP_LOG" \
        || fail "the known-gaps row does not state $EXPECT_GAPS gaps"
    pass "$rows checks, secret-file-permissions WARN present, $EXPECT_GAPS known gaps"
}

step_init() {
    begin_step init
    ( cd "$APP" && "$VAN" init --yes ) >"$STEP_LOG" 2>&1 || fail "vant init --yes failed"
    pass "vant init --yes"
}

step_doctor_after_init() {
    begin_step doctor-after-init
    ( cd "$APP" && "$VAN" doctor ) >"$STEP_LOG" 2>&1
    local rc=$?
    [ "$rc" -eq 0 ] || fail "vant doctor exited $rc after init"
    local rows; rows="$(doctor_rows)"
    [ "$rows" -eq "$EXPECT_CHECKS" ] || fail "doctor ran $rows checks, expected $EXPECT_CHECKS"
    doctor_row '✓' secret-file-permissions >/dev/null \
        || fail "init did not clear the secret-file-permissions warning"
    doctor_row '✓' brain-at-rest >/dev/null \
        || fail "init did not seal the brain at rest (brain-at-rest is not a pass)"
    doctor_row '✓' audit-head-strict >/dev/null \
        || fail "init did not enable the dedicated audit head (audit-head-strict is not a pass)"
    grep -qE "^  ✓ known-gaps-page .*${EXPECT_GAPS} known gaps" "$STEP_LOG" \
        || fail "the known-gaps row does not state $EXPECT_GAPS gaps"
    local warns; warns="$(doctor_warns)"
    [ "$warns" = "$EXPECT_WARN_AFTER_INIT" ] \
        || fail "warn set is [$warns], expected [$EXPECT_WARN_AFTER_INIT] (a new warn is a release decision, not a note)"
    pass "$rows checks, secrets sealed, warn set [$warns]"
}

step_health() {
    begin_step health
    ( cd "$APP" && "$VAN" health ) >"$STEP_LOG" 2>&1
    local rc=$?
    [ "$rc" -eq 0 ] || fail "vant health exited $rc"
    local verdict; verdict="$(grep -E 'Health: (OK|WARN|FAIL|UNKNOWN)' "$STEP_LOG" | tail -1 | sed -e 's/^[[:space:]]*//' -e 's/\x1b\[[0-9;]*[A-Za-z]//g')"
    [ -n "$verdict" ] || fail "vant health printed no verdict line"
    case "$verdict" in
        *FAIL*|*UNKNOWN*) fail "health verdict: $verdict" ;;
    esac
    pass "$verdict"
}

step_qc() {
    begin_step qc
    ( cd "$APP" && "$VAN" qc ) >"$STEP_LOG" 2>&1
    local rc=$?
    [ "$rc" -eq 0 ] || fail "vant qc exited $rc"
    local line; line="$(grep -E 'vant qc: [0-9]+ passed' "$STEP_LOG" | tail -1 | sed 's/^[[:space:]]*//')"
    [ -n "$line" ] || fail "vant qc printed no summary line"
    case "$line" in
        *" 0 failed"*) pass "$line" ;;
        *) fail "$line" ;;
    esac
}

step_test_all() {
    begin_step test-all
    ( cd "$APP" && "$VAN" test-all ) >"$STEP_LOG" 2>&1
    local rc=$?
    [ "$rc" -eq 0 ] || fail "vant test-all exited $rc"
    # test-all prints a `Failed: N` block ONLY when something failed, so the
    # verdict is the absence of one plus N === M in `Passed: N/M`.
    if grep -qE '^Failed: [1-9]' "$STEP_LOG"; then
        fail "vant test-all reported failures ($(grep -oE '^Failed: [0-9]+' "$STEP_LOG" | tail -1))"
    fi
    local counts p n
    counts="$(grep -oE 'Passed: [0-9]+/[0-9]+' "$STEP_LOG" | tail -1)"
    p="${counts#Passed: }"; n="${p#*/}"; p="${p%%/*}"
    [ -n "$p" ] && [ "$p" = "$n" ] || fail "vant test-all's own summary disagrees: ${counts:-no Passed line}"
    pass "vant test-all ${counts:-passed}"
}

step_dashboard() {
    begin_step dashboard
    local app="$PKG/web/dashboard"
    [ -f "$app/package.json" ] || fail "the tarball does not carry web/dashboard/package.json"
    ( cd "$app" && npm ci --no-audit --no-fund ) >"$STEP_LOG" 2>&1 || fail "npm ci in the tarball's dashboard failed"
    ( cd "$app" && npm run build ) >>"$STEP_LOG" 2>&1 || fail "the tarball's dashboard did not build"
    [ -f "$app/dist/index.html" ] || fail "the build produced no dist/index.html"
    # Whatever guard the app's own build script names must resolve INSIDE the
    # artifact: a shipped app cannot reach outside the package. Read the command,
    # do not hardcode the path (the guard moved once already).
    local guard
    guard="$(node -e 'try{const s=require(process.argv[1]).scripts||{};const m=Object.values(s).join(" ").match(/node\s+(\S*require-app-deps\.js)/);if(m)process.stdout.write(m[1]);}catch(e){}' "$app/package.json")"
    if [ -n "$guard" ]; then
        ( cd "$app" && [ -f "$guard" ] ) \
            || fail "the app's build names $guard and the artifact does not carry it"
    fi

    local port
    port="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')"
    local door="$LOG_DIR/door.log"
    ( cd "$APP" && VANT_MCP_SERVE_WEB="$app" VANT_MCP_PORT="$port" VANT_MCP_BIND=127.0.0.1 VANT_GATE_QUIET=1 \
        "$VAN" mcp ) >"$door" 2>&1 &
    local door_pid=$!
    trap 'kill '"$door_pid"' 2>/dev/null || true' EXIT
    local i code=""
    for i in $(seq 1 40); do
        code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/health" 2>/dev/null || true)"
        [ "$code" = "200" ] && break
        sleep 0.25
    done
    [ "$code" = "200" ] || { cat "$door" >>"$STEP_LOG"; fail "the door never answered /health on port $port"; }
    local root_code body
    root_code="$(curl -s -o "$WORK_DIR/index.html" -w '%{http_code}' "http://127.0.0.1:$port/" 2>/dev/null || true)"
    body="$(cat "$WORK_DIR/index.html" 2>/dev/null || true)"
    printf 'GET / -> %s\n%s\n' "$root_code" "$body" >>"$STEP_LOG"
    [ "$root_code" = "200" ] || { cat "$door" >>"$STEP_LOG"; fail "GET / answered $root_code, not the dashboard (is VANT_MCP_SERVE_WEB the app dir, not dist/)"; }
    printf '%s' "$body" | grep -qi '<title>' || fail "GET / answered 200 but not a page (no <title>)"
    printf '%s' "$body" | grep -q '"endpoints"' && fail "GET / answered the door's JSON 404, not the dashboard"
    kill "$door_pid" 2>/dev/null || true
    trap - EXIT
    local title; title="$(printf '%s' "$body" | grep -oiE '<title>[^<]*</title>' | head -1)"
    pass "built and served: GET / 200 $title"
}

# ------------------------------------------------------------- first run gate
# A stranger's first run is not covered by any other step: `init`/`health`/`qc`
# grade a run that already has a brain, and none of them asserts what a NEWCOMER
# reads. This step starts from an empty directory, installs the tarball, and runs
# the documented first commands in order - then grades what they print and what
# lands on disk. It fails on a crash shape, on a WARN the user did not cause, on
# a refusal code, on a guest that cannot be issued or used, and on a brain count
# the code does not predict. Every failure names the sub-step's log file.
FR_SLUGS=""

# fr <slug> <argv...>: run a shipped command in the fresh install, keep its own
# log, and record the exit code. Assertions live with the caller so a failure
# names the assertion, not the shell.
fr() {
    local slug="$1"; shift
    FR_LOG="$FR_DIR/$slug.log"
    FR_SLUGS="$FR_SLUGS ${slug##*-}"
    ( cd "$FR_APP" && "$VAN" "$@" ) >"$FR_LOG" 2>&1
    FR_RC=$?
    cat "$FR_LOG" >>"$STEP_LOG"
    printf '\n===== %s (exit %s) =====\n' "${FR_LOG##*/}" "$FR_RC" >>"$STEP_LOG"
}

# where <slug> <assertion>: the sentence a failure prints, naming the log.
where() { printf '%s (%s.log)' "$2" "$1"; }

# A crash is not a verdict. A first run may print none at all.
assert_no_crash() {
    local log="$1" hit slug="${1##*/}"
    hit="$(grep -nE 'Cannot find module|is not a function|TypeError|ReferenceError|^[[:space:]]+at [^ ]+\.js:[0-9]+:[0-9]+' "$log" | head -1 || true)"
    [ -z "$hit" ] || fail "$(where "${slug%.log}" "a crash on a first run: ${hit}")"
}

# A refusal must name a fix. On a first run nothing refuses at all, so any
# refusal code on a happy path is the finding, and the line is the message.
assert_no_refusal() {
    local log="$1" hit slug="${1##*/}"
    hit="$(grep -nE '(^|[^A-Za-z0-9_])E_[A-Z][A-Z0-9_]{3,}' "$log" | head -1 || true)"
    [ -z "$hit" ] || fail "$(where "${slug%.log}" "a refusal on a first run: ${hit}")"
}

# ---------------------------------------------------------- fresh install (gate)
# A newcomer's install of the packed artifact, measured where the CODE reads it:
# the install's own brain count comes from `vant brain list`, never from a number
# written here, so a change to the default brain set moves the gate with it.
EXPECT_FRESH_INSTALL_MODEL_FILES_MAX=8
EXPECT_FRESH_INSTALL_SKIPS=0
EXPECT_RESTORE_BRAINS=1
FRESH_STONE_FILE="axolotl-p_axolotl-os-2026.svg"
USER_STONE_PW="userpw"

# The install shape both fresh-install steps share: an empty directory outside
# every checkout, its own package.json, the packed artifact, and nothing else.
fi_install() {
    FI_APP="$WORK_DIR/$1"
    rm -rf "$FI_APP"; mkdir -p "$FI_APP"
    printf '{"name":"%s","private":true,"version":"0.0.0"}\n' "$1" >"$FI_APP/package.json"
    ( cd "$FI_APP" && npm i --no-audit --no-fund "$TGZ" ) >"$FI_APP/00-install.log" 2>&1 \
        || fail "npm install of the tarball failed (00-install.log)"
    FI_VAN="$FI_APP/node_modules/.bin/vant"
    FI_STONE="$FI_APP/node_modules/vant-os/models/public/vant/boot/$FRESH_STONE_FILE"
    [ -x "$FI_VAN" ] || fail "the installed artifact has no vant binary (00-install.log)"
    local boot_stones
    boot_stones="$(find "$FI_APP/node_modules/vant-os/models/public/vant/boot" -maxdepth 1 -type f -name '*.svg' 2>/dev/null | sort)"
    [ -z "$boot_stones" ] || fail "the tarball still ships boot stone(s): $boot_stones"
    [ ! -e "$FI_APP/models" ] || fail "the install carries models/ before the first command (00-install.log)"
}

# frun <slug> <vant args...> - runs the INSTALLED binary in the install, not the tree
frun() {
    local slug="$1"; shift
    FI_LOG="$FI_APP/$slug.log"
    ( cd "$FI_APP" && "$FI_VAN" "$@" ) >"$FI_LOG" 2>&1
    FI_RC=$?
}

fi_brains() { find "$FI_APP/models/private" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' '; }

# The code's own inventory: the Private rows of `vant brain list`.
fi_code_brains() {
    awk '/^  Private:/{f=1;next} /^  [A-Za-z]/{f=0} f && /^    - /{n++} END{print n+0}' "$1"
}

# The door a newcomer's dashboard talks to: wait for the answer, not for a clock.
fi_health() {
    local slug="$1" port i code=""
    port="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')"
    ( cd "$FI_APP" && VANT_SERVER_PORT="$port" VANT_SERVER_BIND=127.0.0.1 "$FI_VAN" server ) >"$FI_APP/$slug.log" 2>&1 &
    local pid=$!
    for i in $(seq 1 120); do
        code="$(curl -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/health" 2>/dev/null || true)"
        [ "$code" = "200" ] && break
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.5
    done
    kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
    [ "$code" = "200" ] || fail "$(where "$slug" "GET /health answered '${code:-nothing}' on port $port")"
}

step_fresh_install() {
    begin_step fresh-install
    STEP_LOG="$LOG_DIR/$STEP_NO-fresh-install.log"; : >"$STEP_LOG"
    fi_install fresh-install

    # 1. a fresh boot must land in amnesia: no boot stone ships, and nothing may
    #    be restored behind the newcomer's back.
    frun 01-boot boot
    assert_no_crash "$FI_LOG"; assert_no_refusal "$FI_LOG"
    [ "$FI_RC" -ne 0 ] || fail "$(where 01-boot 'vant boot exited 0 with no local state: the amnesia path is the honest answer')"
    grep -q 'AMNESIA MODE' "$FI_LOG" || fail "$(where 01-boot "boot did not name amnesia mode: $(tail -1 "$FI_LOG")")"
    grep -q 'vant horcrux restore' "$FI_LOG" || fail "$(where 01-boot 'amnesia did not name the deliberate horcrux restore')"
    ! grep -q '\[transform\] Restored' "$FI_LOG" || fail "$(where 01-boot 'boot restored a stone without being asked')"

    # 2. the boot sequence a first command runs still runs cleanly and lands no
    #    restore; with no shipped stone there is no restore attempt to skip.
    frun 02-layers tmp list
    assert_no_crash "$FI_LOG"; assert_no_refusal "$FI_LOG"
    [ "$FI_RC" -eq 0 ] || fail "$(where 02-layers "vant tmp list exited $FI_RC")"
    local skips; skips="$(grep -c 'Horcrux restore skipped:' "$FI_LOG" || true)"
    [ "$skips" = "$EXPECT_FRESH_INSTALL_SKIPS" ] \
        || fail "$(where 02-layers "the boot sequence skipped $skips stone(s); no boot stone ships, so the expected count is $EXPECT_FRESH_INSTALL_SKIPS")"
    ! grep -q '\[transform\] Restored' "$FI_LOG" || fail "$(where 02-layers 'the boot sequence restored a stone without being asked')"

    # 3. the tree stays an install: its brain count is the code's count, the OS
    #    template is not copied in, and the file bound holds.
    frun 03-brains brain list
    assert_no_crash "$FI_LOG"
    local brains code_brains files
    brains="$(fi_brains)"; code_brains="$(fi_code_brains "$FI_LOG")"
    [ "$brains" = "$code_brains" ] \
        || fail "$(where 03-brains "models/private holds $brains brain(s); the code's own inventory reports $code_brains")"
    [ ! -d "$FI_APP/models/public" ] \
        || fail "$(where 03-brains 'the install wrote a public brain tree; the OS template is read from the package')"
    files="$(find "$FI_APP/models" -type f | wc -l | tr -d ' ')"
    [ "$files" -le "$EXPECT_FRESH_INSTALL_MODEL_FILES_MAX" ] \
        || fail "$(where 03-brains "a fresh install left $files file(s) under models/; the bound is $EXPECT_FRESH_INSTALL_MODEL_FILES_MAX")"

    # 4. the door answers
    fi_health 04-health

    # 5. onboard tells a newcomer the truth about an empty brain
    frun 05-onboard-files onboard files
    assert_no_crash "$FI_LOG"
    grep -q '(none yet' "$FI_LOG" || fail "$(where 05-onboard-files "onboard files did not report an empty brain: $(tail -1 "$FI_LOG")")"
    frun 06-onboard-read onboard read identity.md
    assert_no_crash "$FI_LOG"
    [ "$FI_RC" -ne 0 ] || fail "$(where 06-onboard-read 'onboard read identity.md exited 0 on an empty brain')"
    grep -q 'File not found' "$FI_LOG" || fail "$(where 06-onboard-read "the refusal did not name the missing file: $(tail -1 "$FI_LOG")")"

    # 6. no shipped boot stone is present, and checking that changes nothing
    [ ! -e "$FI_STONE" ] || fail "$(where 07-no-stone "the tarball still ships $FRESH_STONE_FILE")"
    [ "$(fi_brains)" = "$code_brains" ] || fail "$(where 07-no-stone "checking the package changed the install's brain count")"

    pass "boot lands in amnesia with no shipped stone ($skips skips, 0 restores), brains $brains = the code's count, $files models file(s), /health 200, onboard refuses an empty brain, no shipped boot stone"
}

# The deliberate restore is its own step: a fresh install mints a one-brain user
# stone, then a second clean install restores it. It stays out of the per-PR run
# and carries its own timing.
step_fresh_install_restore() {
    begin_step fresh-install-restore
    STEP_LOG="$LOG_DIR/$STEP_NO-fresh-install-restore.log"; : >"$STEP_LOG"
    fi_install fresh-install-restore-source
    local started before after secs stone
    stone="$WORK_DIR/fresh-install-user-p_${USER_STONE_PW}.svg"
    rm -f "$stone"
    ( cd "$FI_APP" && "$FI_VAN" start ) >"$FI_APP/00-start.log" 2>&1 \
        || fail "$(where 00-start 'vant start failed while preparing a user stone')"
    ( cd "$FI_APP" && VANT_BRAIN_PASSWORD="$USER_STONE_PW" "$FI_VAN" horcrux create "$stone" --brains vant ) >"$FI_APP/00-create.log" 2>&1 \
        || fail "$(where 00-create 'the user stone could not be minted')"
    [ -f "$stone" ] || fail "$(where 00-create 'the user stone was not written')"
    fi_install fresh-install-restore
    started="$(date +%s)"
    before="$(fi_brains)"
    ( cd "$FI_APP" && VANT_BRAIN_PASSWORD="$USER_STONE_PW" timeout 900 "$FI_VAN" horcrux restore "$stone" ) >"$FI_APP/01-restore.log" 2>&1
    FI_RC=$?; FI_LOG="$FI_APP/01-restore.log"
    secs=$(( $(date +%s) - started ))
    [ "$FI_RC" -eq 0 ] || fail "$(where 01-restore "the deliberate restore exited $FI_RC after ${secs}s")"
    grep -q 'Restore complete' "$FI_LOG" || fail "$(where 01-restore "the restore did not report completion after ${secs}s")"
    after="$(fi_brains)"
    [ "$after" = "$EXPECT_RESTORE_BRAINS" ] \
        || fail "$(where 01-restore "the restore landed $after brain(s); the user stone claims $EXPECT_RESTORE_BRAINS (before: $before)")"
    pass "the deliberate restore adopted $after brain(s) from a user stone in ${secs}s (was $before)"
}


# ------------------------------------------------------------------------ main
while [ $# -gt 0 ]; do
    case "$1" in
        --head) HEAD="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --tree) TREE="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --tarball) TARBALL="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --work-dir) WORK_DIR="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --only) ONLY="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --skip-dashboard) SKIP_DASHBOARD=1; shift ;;
        --keep) KEEP=1; shift ;;
        -h|--help|help) usage; exit 0 ;;
        --version) echo "release-rehearsal $VERSION_OF_SCRIPT"; exit 0 ;;
        *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
done

TREE="$(cd "$TREE" && pwd -P)"
EXPECT_VERSION="$(node -p "require('$TREE/package.json').version" 2>/dev/null || echo unknown)"
OWNER_SHEET="$TREE/release/v0.8.6-owner-steps.md"
RC_SHEET="$TREE/release/v0.8.6-rc-package-docker.md"

if [ -z "$WORK_DIR" ]; then
    WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/vant-rehearsal.XXXXXX")"
else
    mkdir -p "$WORK_DIR"
fi
WORK_DIR="$(cd "$WORK_DIR" && pwd -P)"
assert_outside_checkout "$WORK_DIR"
LOG_DIR="$WORK_DIR/logs"
mkdir -p "$LOG_DIR" "$WORK_DIR/tarball"

drop_inherited_env
[ -n "$HEAD" ] || HEAD="$(git rev-parse --short=8 HEAD 2>/dev/null || echo unknown)"

say ""
say "Vant release rehearsal: the documented release path against the packed tarball"
say "work dir: $WORK_DIR"
say ""

RUN_STEPS=""
if [ -n "$ONLY" ]; then
    RUN_STEPS="$(printf '%s' "$ONLY" | tr ',' ' ')"
else
    RUN_STEPS="$STEPS"
    [ "$SKIP_DASHBOARD" -eq 1 ] && RUN_STEPS="${RUN_STEPS% dashboard}"
fi
for s in $RUN_STEPS; do
    case " $STEPS " in
        *" $s "*) ;;
        *) echo "unknown step: $s (steps: $STEPS)" >&2; exit 2 ;;
    esac
done
STEP_TOTAL="$(printf '%s\n' $RUN_STEPS | wc -l | tr -d ' ')"

# `sheets` needs the pack measurement and both `fresh-install` steps need the
# artifact; pack first even for a subset. They make their OWN installs, so they do
# not need the `install` step - that keeps each runnable alone in CI.
case " $RUN_STEPS " in
    *" sheets "*|*" fresh-install "*|*" fresh-install-restore "*)
        case " $RUN_STEPS " in *" pack "*) ;; *) RUN_STEPS="pack $RUN_STEPS"; STEP_TOTAL=$((STEP_TOTAL + 1)) ;; esac ;;
esac

for s in $RUN_STEPS; do
    case "$s" in
        preflight) step_preflight ;;
        pack) step_pack ;;
        sheets) step_sheets ;;
        install) step_install ;;
        doctor-before-init) step_doctor_before_init ;;
        init) step_init ;;
        doctor-after-init) step_doctor_after_init ;;
        health) step_health ;;
        qc) step_qc ;;
        test-all) step_test_all ;;
        dashboard) step_dashboard ;;
        fresh-install) step_fresh_install ;;
        fresh-install-restore) step_fresh_install_restore ;;
    esac
done

say ""
say "REHEARSAL: PASS ($STEP_TOTAL steps, head $HEAD, version $EXPECT_VERSION)"
if [ "$KEEP" -eq 1 ]; then say "work dir kept: $WORK_DIR"; else rm -rf "$WORK_DIR"; fi
exit 0
