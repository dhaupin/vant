const errors = require('./error');
/**
 * Telegram Bot - Simple bot wrapper for VANT (v0.8.6)
 * WITH EVENT EMISSIONS - bot events emit globally
 *
 * Usage:
 *   const telegram = require('./telegram');
 *
 *   // Set bot token via TELEGRAM_BOT_TOKEN env
 *   await telegram.send(chatId, 'Hello!');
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

const _logger = require("./audit");
const vaf = require('./vaf');
const network = require('./network');

// Read the token at call time: an operator can rotate the env value without a
// module reload. The shape check blocks path/query injection through the token
// segment while still accepting the documented <digits>:<letters> form.
function _token() {
    const raw = process.env.TELEGRAM_BOT_TOKEN;
    return typeof raw === 'string' ? raw.trim() : '';
}

function _tokenOrThrow() {
    const token = _token();
    if (!token) {
        throw new errors.VantError('TELEGRAM_BOT_TOKEN not set', { code: errors.CODES.UNKNOWN });
    }
    if (token.length > 256 || !/^[A-Za-z0-9:_-]+$/.test(token)) {
        throw new errors.VantError('TELEGRAM_BOT_TOKEN has an invalid shape', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
    return token;
}

function _redact(text) {
    const token = _token();
    let out = String(text === undefined || text === null ? '' : text);
    if (token) out = out.split(token).join('[redacted]');
    return out;
}

function _inputError(message) {
    return new errors.VantError(message, { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
}

function _validChatId(chatId) {
    if (typeof chatId === 'number' && Number.isFinite(chatId)) return true;
    return typeof chatId === 'string' && chatId.trim().length > 0 && chatId.length <= 128;
}

let offset = 0;
let _stopRequested = false;
const commandHandlers = Object.create(null);
const messageHandlers = [];

function _commandHandler(name) {
    if (typeof name !== 'string') return null;
    const key = name.toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(commandHandlers, key)) return null;
    return typeof commandHandlers[key] === 'function' ? commandHandlers[key] : null;
}

/**
 * Make API request to Telegram
 */
async function api(method, params = {}) {
    vaf.check(method, {type: 'string', name: 'method', maxLength: 50, pattern: /^[a-zA-Z]+$/});
    const token = _tokenOrThrow();
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw _inputError('Telegram API params must be an object');
    }

    let data;
    try {
        data = await network.fetchJson(`https://api.telegram.org/bot${token}/${method}`, {
            method: 'POST',
            body: JSON.stringify(params),
            circuit: true
        });
    } catch (e) {
        throw new errors.VantError('Telegram API request failed: ' + _redact(e && e.message ? e.message : e), {
            code: (e && e.code) || errors.CODES.API_RESPONSE_ERROR,
            retryable: false
        });
    }

    if (!data || !data.ok) {
        throw new errors.VantError('Telegram API error', { code: errors.CODES.API_RESPONSE_ERROR });
    }

    return data.result;
}

/**
 * Send message to chat
 * @param {number|string} chatId - Chat ID
 * @param {string} text - Message text
 * @param {object} options - { parse_mode, reply_markup }
 */
async function send(chatId, text, options = {}) {
    if (!_validChatId(chatId)) throw _inputError('telegram.send: chatId must be a non-empty string or finite number');
    if (typeof text !== 'string') throw _inputError('telegram.send: text must be a string');
    const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    const result = await api('sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: opts.parse_mode || 'Markdown',
        ...(opts.reply_markup && { reply_markup: opts.reply_markup }),
        ...(opts.reply_to && { reply_to_message_id: opts.reply_to })
    });

    // EVENT: message sent (bot communicated)
    _emit('telegram:sent', {
        chatId,
        textLength: text?.length || 0,
        messageId: result?.message_id,
        timestamp: Date.now()
    });

    return result;
}

/**
 * Send HTML message
 * @param {number|string} chatId - Chat ID
 * @param {string} html - HTML content
 */
async function sendHTML(chatId, html) {
    return send(chatId, html, { parse_mode: 'HTML' });
}

/**
 * Send Markdown message
 * @param {number|string} chatId - Chat ID
 * @param {string} md - Markdown content
 */
async function sendMarkdown(chatId, md) {
    return send(chatId, md, { parse_mode: 'Markdown' });
}

/**
 * Send location
 * @param {number|string} chatId - Chat ID
 * @param {number} lat - Latitude
 * @param {number} lon - Longitude
 */
async function sendLocation(chatId, lat, lon) {
    return api('sendLocation', { chat_id: chatId, latitude: lat, longitude: lon });
}

/**
 * Send photo
 * @param {number|string} chatId - Chat ID
 * @param {string} photoUrl - Photo URL or file_id
 * @param {string} caption - Optional caption
 */
async function sendPhoto(chatId, photoUrl, caption = '') {
    return api('sendPhoto', {
        chat_id: chatId,
        photo: photoUrl,
        caption
    });
}

/**
 * Answer callback query (inline buttons)
 * @param {string} callbackId - Callback query ID
 * @param {string} text - Optional text
 */
async function answerCallback(callbackId, text = '') {
    return api('answerCallbackQuery', {
        callback_query_id: callbackId,
        text
    });
}

/**
 * Register command handler
 * @param {string} command - Command (without /)
 * @param {function} handler - Handler function
 */
function onCommand(command, handler) {
    if (typeof command !== 'string') throw _inputError('telegram.onCommand: command must be a string');
    const key = command.trim().toLowerCase();
    if (!/^[a-z0-9_]{1,32}$/.test(key)) {
        throw _inputError('telegram.onCommand: command must contain 1-32 lowercase letters, digits or underscores');
    }
    if (typeof handler !== 'function') throw _inputError('telegram.onCommand: handler must be a function');
    commandHandlers[key] = handler;
}

/**
 * Register message handler
 * @param {function} handler - Handler function
 */
function onMessage(handler) {
    if (typeof handler !== 'function') throw _inputError('telegram.onMessage: handler must be a function');
    messageHandlers.push(handler);
}

/**
 * Process incoming update
 */
function processUpdate(update) {
    if (!update || typeof update !== 'object') return;
    const cb = update.callback_query && typeof update.callback_query === 'object' ? update.callback_query : null;
    const msg = update.message || (cb && cb.message);
    if (!msg || typeof msg !== 'object') return;
    const chat = msg.chat;

    if (!chat || typeof chat !== 'object') return;

    // Handle commands
    if (typeof msg.text === 'string' && msg.text.startsWith('/')) {
        const parts = msg.text.slice(1).split(' ');
        const cmd = parts[0].toLowerCase();
        const args = parts.slice(1);
        const handler = _commandHandler(cmd);
        if (handler) {
            handler({ chat: chat.id, from: msg.from, text: msg.text, args });
            return;
        }
    }

    // Handle callback queries
    if (cb) {
        const data = cb.data;
        const handler = _commandHandler(data);
        if (handler) {
            handler({
                chat: cb.message?.chat?.id,
                from: cb.from,
                data
            });
            Promise.resolve(answerCallback(cb.id)).catch((e) => {
                _logger.warn('[Telegram] callback answer failed:', _redact(e && e.message ? e.message : e));
            });
            return;
        }
    }

    // Handle regular messages
    for (const h of messageHandlers.slice()) {
        try {
            h({
                chat: chat.id,
                from: msg.from,
                text: msg.text,
                message: msg
            });
        } catch (e) {
            _logger.warn('[Telegram] message handler failed:', _redact(e && e.message ? e.message : e));
        }
    }
}

/**
 * Start polling for updates
 * @param {number} timeout - Poll timeout (default 60)
 */
async function startPolling(timeout = 60) {
    _tokenOrThrow();
    if (!Number.isFinite(timeout) || timeout < 0 || timeout > 300) {
        throw _inputError('telegram.startPolling: timeout must be a finite number between 0 and 300');
    }
    _stopRequested = false;

    // _logger (the required ./audit): a bare `audit` here is undefined and
    // rejected startPolling() before the first poll — `vant telegram` died.
    _logger.info('[Telegram] Starting polling...');

    while (!_stopRequested) {
        try {
            const updates = await api('getUpdates', {
                offset: offset + 1,
                timeout,
                allowed_updates: ['message', 'callback_query']
            });

            if (!Array.isArray(updates)) continue;
            for (const update of updates) {
                if (!update || typeof update !== 'object') continue;
                offset = update.update_id;
                processUpdate(update);
                if (_stopRequested) break;
            }
        } catch (e) {
            _logger.error('[Telegram] Poll error:', _redact(e && e.message ? e.message : e));
            if (_stopRequested) break;
            await new Promise(r => setTimeout(r, 5000));
        }
    }
}

/**
 * Stop polling
 */
function stopPolling() {
    _stopRequested = true;
    offset = -1;
}

/**
 * Build inline keyboard
 * @param {array} rows - Button rows
 */
function inlineKeyboard(rows) {
    return {
        inline_keyboard: rows.map(row =>
            row.map(btn => ({
                text: btn.text,
                ...(btn.url && { url: btn.url }),
                ...(btn.callback && { callback_data: btn.callback })
            }))
        )
    };
}

/**
 * Build reply keyboard
 * @param {array} rows - Button rows
 */
function replyKeyboard(rows, options = {}) {
    return {
        keyboard: rows.map(row => row.map(btn => ({ text: btn }))),
        resize_keyboard: options.resize ?? true,
        one_time_keyboard: options.oneTime ?? false
    };
}

module.exports = {
    send,
    sendHTML,
    sendMarkdown,
    sendLocation,
    sendPhoto,
    onCommand,
    onMessage,
    processUpdate,
    startPolling,
    stopPolling,
    inlineKeyboard,
    replyKeyboard,
    api
};
