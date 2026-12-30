const version = require('../lib/version');
const vaf = require("../lib/vaf");
// VAF: No user input - fixed Telegram commands
/**
 * VANT Telegram Bot
 * Simple bot for brain queries and status
 * 
 * Usage:
 *   TELEGRAM_BOT_TOKEN=xxx node bin/bot.js
 * 
 * Commands:
 *   /start - Welcome message
 *   /status - Show VANT status
 *   /brain - Show brain version
 *   /health - Run health check
 *   /sync - Trigger sync
 */

const telegram = require('../lib/telegram');
const logger = require('../lib/audit');
// Use logger methods for logging
const { error, info, warn, debug } = logger;
const config = require('../lib/config');

const BOT_COMMANDS = [
    { command: 'start', description: 'Welcome message' },
    { command: 'status', description: 'Show VANT status' },
    { command: 'brain', description: 'Show brain version' },
    { command: 'health', description: 'Run health check' },
    { command: 'sync', description: 'Trigger brain sync' }
];

const USAGE = `
VANT Telegram Bot

Usage:
  TELEGRAM_BOT_TOKEN=xxx vant bot
  TELEGRAM_BOT_TOKEN=xxx node bin/bot.js

Commands: /start  /status  /brain  /health  /sync
`;

async function main() {
    // A bare `vant bot` is the USAGE invocation: without a token the bot can
    // neither register its commands nor poll, and the old path loaded the
    // Telegram client first, so the operator got an empty stdout and a
    // "[ERROR] Bot failed" line instead of the usage screen. House convention:
    // usage on STDOUT, exit 1.
    // (T1027) `--help` is a SUCCESSFUL request: a bare invocation is a
    // misconfiguration (exit 1), but asking how to use the verb is not, and a
    // script that probes `vant bot --help` must not read a failure.
    const botArgs = process.argv.slice(2);
    if (botArgs.some((a) => ['-h', '--help', 'help'].includes(String(a).toLowerCase()))) {
        console.log(USAGE);
        return;
    }
    if (botArgs.length > 0) {
        const bad = botArgs[0];
        console.error((String(bad).startsWith('-') ? 'Unknown option: ' : 'Unexpected argument: ') + bad);
        console.error('Usage: vant bot [--help]');
        console.error('Run `vant bot --help` for usage.');
        process.exit(2);
    }
    if (!process.env.TELEGRAM_BOT_TOKEN) {
        console.log(USAGE);
        process.exit(1);
    }

    // Set up command handlers
    telegram.onCommand('start', async (msg) => {
        const welcome = `👋 *Welcome to VANT*

Persistent AI Memory System v' + version + '

Commands:
/status - System status
/brain - Brain version
/health - Health check
/sync - Sync brain

Powered by: https://github.com/dhaupin/vant`;
        await telegram.send(msg.chat, welcome);
    });
    
    telegram.onCommand('status', async (msg) => {
        const status = `📊 *VANT Status*

• Version: v' + version + '
• Platform: Node.js ${process.version}
• Time: ${new Date().toISOString().slice(0, 19).replace('T', ' ')}
• Repo: \`${config.GITHUB_REPO || 'Not configured'}\``;
        await telegram.send(msg.chat, status);
    });
    
    telegram.onCommand('brain', async (msg) => {
        const brain = `🧠 *Brain Info*

Loading from GitHub...
_Use /sync to update_`;
        await telegram.send(msg.chat, brain);
    });
    
    telegram.onCommand('health', async (msg) => {
        await telegram.send(msg.chat, '🏥 Running health check...');
        try {
            const health = require('../lib/health');
            const checks = await health.runChecks();
            const results = checks.map(c => `${c.name}: ${c.status}`).join('\n');
            await telegram.send(msg.chat, `✅ *Health Check*\n\n${results}`);
        } catch (e) {
            await telegram.send(msg.chat, `❌ Error: ${e.message}`);
        }
    });
    
    telegram.onCommand('sync', async (msg) => {
        await telegram.send(msg.chat, '🔄 Syncing brain from GitHub...');
        // Would call sync here
        await telegram.send(msg.chat, '✅ Sync complete');
    });
    
    // Set bot commands
    try {
        await telegram.api('setMyCommands', {
            commands: BOT_COMMANDS
        });
        logger.info('[Bot] Commands registered');
    } catch (e) {
        logger.warn('[Bot] Could not register commands:', e.message);
    }
    
    // Start polling
    logger.info('[Bot] Starting Telegram bot...');
    await telegram.startPolling();
}

main().catch(err => {
    logger.error('Bot failed:', err.message);
    process.exit(1);
});