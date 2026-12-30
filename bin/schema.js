#!/usr/bin/env node
/**
 * Vant Schema CLI
 *
 * (audit round 20) Each verb printed "Validating: <file>" / "Checking against
 * schema: <x>" and exited 0 without calling lib/schema.js - a validation step
 * that validated nothing. `validate`/`lint` now call validateFile() (the
 * brain-storage validator) and set the exit code from its verdict; the verbs
 * whose capability the lib genuinely lacks (a schema-vs-data evaluator and a
 * schema generator) refuse with a named reason and rc 1.
 *
 * Usage:
 *   vant schema validate <file>     Validate a brain-storage file (rc 1 if invalid)
 *   vant schema lint <file>         Alias of validate
 *
 * Exit codes: 0 valid · 1 invalid or refusal · 2 usage error.
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'help';
const HINT = 'Run `vant schema --help` for usage.';

const USAGE = `Vant Schema CLI - schema validation

Usage:
  vant schema validate <file>      Validate a brain-storage file against its schema
  vant schema lint <file>          Alias of validate
  vant schema check <schema> <data>  Refused: no schema-vs-data evaluator
  vant schema generate <type>       Refused: no schema generator

Exit codes: 0 valid · 1 invalid or refusal · 2 usage error`;

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(USAGE);
    process.exit(0);
}

function refuse(verb, why) {
    console.error('Refused: ' + verb + ' is not implemented. ' + why);
    process.exit(1);
}

rejectUnknownFlags(args, [], USAGE, HINT);
const schema = require('../lib/schema');

if (subcmd === 'validate' || subcmd === 'valid' || subcmd === 'lint') {
    const file = args[1];
    if (!file) refuseUsage('Missing file.', 'Usage: vant schema ' + subcmd + ' <file>', HINT);
    if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant schema ' + subcmd + ' <file>', HINT);
    const r = schema.validateFile(file);
    console.log(JSON.stringify(r, null, 2));
    if (r && r.valid === true) process.exit(0);
    console.error('\u2717 invalid: ' + ((r && r.error) || 'unknown'));
    process.exit(1);
}

if (subcmd === 'check' || subcmd === 'test') {
    if (!args[1] || args.slice(2).join(' ').trim() === '') {
        refuseUsage('Missing schema or data.', 'Usage: vant schema check <schema> <data>', HINT);
    }
    if (args.length > 3) refuseUsage('Unexpected argument: ' + args[3], 'Usage: vant schema check <schema> <data>', HINT);
    return refuse('schema check',
        'lib/schema.js exports validateFile()/validateState()/isValid(); there is no ' +
        'arbitrary schema-vs-data evaluator to call.');
}

if (subcmd === 'generate' || subcmd === 'gen') {
    if (!args[1]) refuseUsage('Missing type.', 'Usage: vant schema generate <type>', HINT);
    if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant schema generate <type>', HINT);
    return refuse('schema generate',
        'lib/schema.js ships fixed BRAIN_SCHEMA/LTC_SCHEMA constants; it cannot ' +
        'generate a new schema.');
}

refuseUsage('Unknown schema command: ' + subcmd, USAGE, HINT);
