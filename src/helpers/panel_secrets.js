const crypto = require('crypto');

// Permissions that let a member use the admin panel, and the area each one opens.
const PANEL_PERMISSIONS = ['announcement', 'onboarding', 'scripts'];

const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const LOGIN_CODES_PER_HOUR = 3;

function has_panel_access(permissions) {
    return Array.isArray(permissions) && permissions.some(p => PANEL_PERMISSIONS.includes(p));
}

// Sign-in codes are six digits. Only an HMAC of each is stored, keyed with the internal
// token that the bot and the panel share, so a database dump alone can't be brute-forced.
function code_key() {
    const key = process.env.PANEL_INTERNAL_TOKEN;
    if (!key || key.length < 32) {
        throw new Error('PANEL_INTERNAL_TOKEN must be set (at least 32 characters) to use the admin panel');
    }
    return key;
}

function normalize_code(code) {
    return String(code || '').replace(/\D/g, '');
}

function hash_code(code) {
    return crypto.createHmac('sha256', code_key()).update('login-code:' + normalize_code(code)).digest('hex');
}

function new_code() {
    return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function format_code(code) {
    return code.slice(0, 3) + ' ' + code.slice(3);
}

function new_session_token() {
    return crypto.randomBytes(32).toString('base64url');
}

function hash_token(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function panel_enabled() {
    return Boolean(process.env.PANEL_URL && process.env.PANEL_INTERNAL_TOKEN);
}

module.exports = {
    PANEL_PERMISSIONS,
    LOGIN_CODE_TTL_MS,
    LOGIN_CODES_PER_HOUR,
    has_panel_access,
    hash_code,
    new_code,
    format_code,
    normalize_code,
    new_session_token,
    hash_token,
    panel_enabled,
};
