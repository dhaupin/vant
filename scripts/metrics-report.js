#!/usr/bin/env node
/**
 * Posture report (vant#610).
 *
 * Counts refusals recorded in the durable audit ledger, by code, by module and
 * by actor, plus the chain-witness ratio. The window AND the source path print
 * on every run so the number is checkable by hand:
 *
 *   node scripts/metrics-report.js --since 7d
 *   node scripts/metrics-report.js --since 24h --json
 *   node scripts/metrics-report.js --since 30d --prometheus
 *
 * Exit codes: 0 report printed (whatever the verdict), 1 usage/refusal,
 * 2 the ledger exists but could not be read (a refusal, never an absence).
 *
 * This does NOT expose an endpoint. The Prometheus text is for an operator to
 * serve behind their own loopback-only listener (docs/operations/posture-metrics.md).
 */

'use strict';

const path = require('path');

function usage() {
    console.error('usage: node scripts/metrics-report.js [--since 7d] [--json] [--prometheus]');
}

function main(argv) {
    let since = '7d';
    let json = false;
    let prometheus = false;
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--since') {
            since = argv[++i];
            if (!since) { usage(); return 1; }
        } else if (a === '--json') json = true;
        else if (a === '--prometheus') prometheus = true;
        else if (a === '-h' || a === '--help') { usage(); return 0; }
        else { usage(); return 1; }
    }

    const metrics = require('../lib/posture-metrics');
    const audit = require('../lib/audit');

    let window;
    try { window = metrics.parseWindow(since); }
    catch (e) {
        console.error('metrics-report: ' + e.message + ' [' + (e.code || 'E_METRICS_WINDOW') + ']');
        return 1;
    }

    let ledger;
    try { ledger = audit.getLedger(); }
    catch (e) {
        console.error('metrics-report: the ledger could not be read: ' + e.message +
            ' [' + (e.code || 'E_LEDGER_UNREADABLE') + ']');
        return 2;
    }

    // The source, printed so a reader can `jq` it themselves.
    let source = '(unknown)';
    try {
        const brain = require('../lib/brain');
        if (typeof brain.getBrainPath === 'function') source = path.join(brain.getBrainPath(), '.audit.json');
    } catch { /* the path is a courtesy; the counts are the report */ }

    const report = metrics.aggregate(ledger.entries || [], { window });

    if (json) {
        console.log(JSON.stringify({
            source,
            ...report,
            counts: { code: Object.keys(report.byCode).length, module: Object.keys(report.byModule).length, actor: Object.keys(report.byActor).length }
        }, null, 2));
        return 0;
    }
    if (prometheus) {
        process.stdout.write(metrics.renderPrometheus(report));
        return 0;
    }

    console.log('posture metrics ' + report.schema);
    console.log('  window   ' + report.window.spec + '  (' + report.window.since + ' .. ' + report.window.until + ')');
    console.log('  source   ' + source);
    console.log('  rows     ' + report.rows + (report.undated ? '  (' + report.undated + ' undated excluded)' : ''));
    console.log('  refusals ' + report.refusals);
    console.log('  verdict  ' + report.verdict.toUpperCase() +
        (report.verdict === 'live' ? '' : '  <- zero refusals is a control that stopped running, not success'));
    console.log('  chain    ' + report.chain.hashed + '/' + report.chain.rows + ' rows carry a digest (ratio ' +
        report.chain.ratio.toFixed(3) + '), ' + report.chain.chained + ' name a predecessor');
    const top = Object.entries(report.byCode).slice(0, 8);
    if (top.length) {
        console.log('  by code  ' + top.map(([k, v]) => k + '=' + v).join(' '));
        console.log('  by module ' + Object.entries(report.byModule).slice(0, 6).map(([k, v]) => k + '=' + v).join(' '));
    }
    if (report.caps && (Object.keys(report.byCode).length >= report.caps.code ||
        Object.keys(report.byModule).length >= report.caps.module ||
        Object.keys(report.byActor).length >= report.caps.actor)) {
        console.log('  note     at least one label set hit its cap; the rest is in the "other" bucket');
    }
    return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main };
