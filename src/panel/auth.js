// Sign-in with a one-time code from the bot, and cookie sessions checked on every request.
const { gql, bot } = require('./clients');
const { hash_code, normalize_code, new_session_token, hash_token, has_panel_access } = require('../helpers/panel_secrets');

const SESSION_HOURS = 12;
const IDLE_MINUTES = 30;
const TOUCH_EVERY_MS = 60 * 1000;
const FAILS_PER_IP = 5;
const FAILS_GLOBAL = 50;
const FAIL_WINDOW_MS = 15 * 60 * 1000;

const AUTH = { role: 'panel_auth' };

const q = {
    findCode: `
query FindCode($code_hash: String!, $now: timestamptz!) {
    panel_login_codes(where: {code_hash: {_eq: $code_hash}, used_at: {_is_null: true}, expires_at: {_gt: $now}}) {
        id
        membership_id
        community_id
    }
}`,
    useCode: `
mutation UseCode($id: uuid!, $now: timestamptz!) {
    update_panel_login_codes(where: {id: {_eq: $id}, used_at: {_is_null: true}}, _set: {used_at: $now}) { affected_rows }
}`,
    member: `
query AuthMember($id: uuid!) {
    memberships_by_pk(id: $id) { id name permissions community_id }
}`,
    createSession: `
mutation CreateSession($object: panel_sessions_insert_input!, $event: audit_events_insert_input!) {
    insert_panel_sessions_one(object: $object) { id }
    insert_audit_events(objects: [$event]) { affected_rows }
}`,
    session: `
query Session($token_hash: String!) {
    panel_sessions(where: {token_hash: {_eq: $token_hash}}) {
        id
        membership_id
        community_id
        last_seen_at
        expires_at
        revoked_at
        membership { id name permissions community_id }
    }
}`,
    touch: `
mutation Touch($id: uuid!, $now: timestamptz!) {
    update_panel_sessions_by_pk(pk_columns: {id: $id}, _set: {last_seen_at: $now}) { id }
}`,
    revoke: `
mutation Revoke($id: uuid!, $now: timestamptz!) {
    update_panel_sessions_by_pk(pk_columns: {id: $id}, _set: {revoked_at: $now}) { id }
}`,
};

// In-memory failure counts. One panel process serves a community, so this is enough to
// stop guessing: 5 wrong codes per address, 50 across everyone, per 15 minutes.
const failures = { by_ip: new Map(), all: [] };

function prune(list, now) {
    while (list.length && list[0] <= now - FAIL_WINDOW_MS) list.shift();
    return list;
}

function locked_out(ip, now = Date.now()) {
    const mine = prune(failures.by_ip.get(ip) || [], now);
    return mine.length >= FAILS_PER_IP || prune(failures.all, now).length >= FAILS_GLOBAL;
}

function record_failure(ip, now = Date.now()) {
    const mine = failures.by_ip.get(ip) || [];
    mine.push(now);
    failures.by_ip.set(ip, mine);
    failures.all.push(now);
}

function reset_failures() {
    failures.by_ip.clear();
    failures.all.length = 0;
}

function describe_browser(ua = '') {
    const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'a browser';
    const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
    return os ? `${browser} on ${os}` : browser;
}

class AuthError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

async function login(code, { ip, user_agent, now = new Date() }) {
    if (locked_out(ip, now.getTime())) {
        throw new AuthError(429, 'Too many wrong codes. Wait 15 minutes, then send #login again.');
    }
    const digits = normalize_code(code);
    const fail = () => {
        record_failure(ip, now.getTime());
        const left = FAILS_PER_IP - (failures.by_ip.get(ip) || []).length;
        return new AuthError(401, left > 0
            ? `That code didn't work. Check it, or send #login for a new one. ${left} ${left === 1 ? 'try' : 'tries'} left.`
            : 'Too many wrong codes. Wait 15 minutes, then send #login again.');
    };
    if (digits.length !== 6) throw fail();
    const found = await gql(q.findCode, { code_hash: hash_code(digits), now: now.toISOString() }, AUTH);
    const row = found.panel_login_codes[0];
    if (!row) throw fail();
    const used = await gql(q.useCode, { id: row.id, now: now.toISOString() }, AUTH);
    if (used.update_panel_login_codes.affected_rows !== 1) throw fail();
    const member = (await gql(q.member, { id: row.membership_id }, AUTH)).memberships_by_pk;
    if (!member || member.community_id !== row.community_id || !has_panel_access(member.permissions)) {
        throw new AuthError(403, "You don't have a role that can use the panel.");
    }
    const token = new_session_token();
    const browser = describe_browser(user_agent);
    await gql(q.createSession, {
        object: {
            membership_id: member.id,
            community_id: member.community_id,
            token_hash: hash_token(token),
            user_agent: browser,
            expires_at: new Date(now.getTime() + SESSION_HOURS * 3600 * 1000).toISOString(),
        },
        event: {
            community_id: member.community_id,
            actor_membership_id: member.id,
            actor_name: member.name,
            action: 'sign_in',
            details: { browser },
        },
    }, AUTH);
    const when = now.toISOString().slice(11, 16);
    bot('/internal/notify', {
        community_id: member.community_id,
        membership_id: member.id,
        text: `New admin panel sign-in at ${when} UTC from ${browser}. Not you? Send #logout to end every session.`,
    }).catch(err => console.error('Could not send sign-in notice:', err.message));
    return { token, member };
}

// Returns { session, member } for a valid cookie token, or null. Permissions are read
// fresh every time, so leaving a role group ends panel access at once.
async function check_session(token, now = new Date()) {
    if (!token) return null;
    const result = await gql(q.session, { token_hash: hash_token(token) }, AUTH);
    const s = result.panel_sessions[0];
    if (!s || s.revoked_at) return null;
    const t = now.getTime();
    if (Date.parse(s.expires_at) <= t || Date.parse(s.last_seen_at) <= t - IDLE_MINUTES * 60 * 1000) {
        await gql(q.revoke, { id: s.id, now: now.toISOString() }, AUTH);
        return null;
    }
    const member = s.membership;
    if (!member || !has_panel_access(member.permissions)) {
        await gql(q.revoke, { id: s.id, now: now.toISOString() }, AUTH);
        return null;
    }
    if (t - Date.parse(s.last_seen_at) > TOUCH_EVERY_MS) {
        await gql(q.touch, { id: s.id, now: now.toISOString() }, AUTH);
    }
    return { session: s, member };
}

async function revoke(session_id, now = new Date()) {
    await gql(q.revoke, { id: session_id, now: now.toISOString() }, AUTH);
}

module.exports = { login, check_session, revoke, locked_out, record_failure, reset_failures, describe_browser, AuthError, SESSION_HOURS, IDLE_MINUTES };
