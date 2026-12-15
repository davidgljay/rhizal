// Signal-side commands for the admin panel: #login sends a one-time sign-in code,
// #logout ends every panel session, and STOP / START control announcements.
const { graphql } = require('../apis/graphql');
const Message = require('../models/message');
const {
    has_panel_access, hash_code, new_code, format_code, panel_enabled,
    LOGIN_CODE_TTL_MS, LOGIN_CODES_PER_HOUR, PANEL_PERMISSIONS,
} = require('../helpers/panel_secrets');

const queries = {
    recentCodes: `
query RecentLoginCodes($membership_id: uuid!, $since: timestamptz!, $now: timestamptz!, $code_hash: String!) {
    recent: panel_login_codes_aggregate(where: {membership_id: {_eq: $membership_id}, created_at: {_gte: $since}}) {
        aggregate { count }
    }
    clash: panel_login_codes(where: {code_hash: {_eq: $code_hash}, used_at: {_is_null: true}, expires_at: {_gt: $now}}) {
        id
    }
}`,
    insertCode: `
mutation InsertLoginCode($membership_id: uuid!, $community_id: uuid!, $code_hash: String!, $expires_at: timestamptz!) {
    insert_panel_login_codes_one(object: {membership_id: $membership_id, community_id: $community_id, code_hash: $code_hash, expires_at: $expires_at}) {
        id
    }
}`,
    revokeSessions: `
mutation RevokeSessions($membership_id: uuid!, $now: timestamptz!) {
    update_panel_sessions(where: {membership_id: {_eq: $membership_id}, revoked_at: {_is_null: true}, expires_at: {_gt: $now}}, _set: {revoked_at: $now}) {
        affected_rows
    }
    delete_panel_login_codes(where: {membership_id: {_eq: $membership_id}, used_at: {_is_null: true}}) {
        affected_rows
    }
}`,
    audit: `
mutation Audit($event: audit_events_insert_input!) {
    insert_audit_events_one(object: $event) { id }
}`,
    setOptOut: `
mutation SetOptOut($id: uuid!, $value: Boolean!) {
    update_memberships_by_pk(pk_columns: {id: $id}, _set: {opted_out_announcements: $value}) { id }
}`,
};

function reply(membership, text) {
    return Message.send(membership.community.id, membership.id, membership.user.phone, membership.community.bot_phone, text, false);
}

async function audit(membership, action, details = {}) {
    try {
        await graphql(queries.audit, { event: {
            community_id: membership.community.id,
            actor_membership_id: membership.id,
            actor_name: membership.name || null,
            action,
            details,
        } });
    } catch (err) {
        console.error('Could not write audit event:', err.message);
    }
}

async function handle_login(membership, now = new Date()) {
    if (!panel_enabled()) {
        return false;
    }
    if (!has_panel_access(membership.permissions)) {
        await reply(membership, 'Only members with ' + PANEL_PERMISSIONS.join(', ') + ' permission can sign in to the admin panel.');
        return true;
    }
    let code, code_hash, result;
    for (let attempt = 0; attempt < 5; attempt++) {
        code = new_code();
        code_hash = hash_code(code);
        result = await graphql(queries.recentCodes, {
            membership_id: membership.id,
            since: new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
            now: now.toISOString(),
            code_hash,
        });
        if (result.data.recent.aggregate.count >= LOGIN_CODES_PER_HOUR) {
            await reply(membership, `You've asked for ${LOGIN_CODES_PER_HOUR} sign-in codes in the last hour. Please wait a while and try again.`);
            await audit(membership, 'login_code_refused', { reason: 'rate_limited' });
            return true;
        }
        if (result.data.clash.length === 0) {
            break;
        }
        code = null;
    }
    if (!code) {
        throw new Error('Could not pick an unused sign-in code');
    }
    await graphql(queries.insertCode, {
        membership_id: membership.id,
        community_id: membership.community.id,
        code_hash,
        expires_at: new Date(now.getTime() + LOGIN_CODE_TTL_MS).toISOString(),
    });
    await audit(membership, 'login_code_sent');
    await reply(membership, `Your admin panel code is ${format_code(code)}. It works once, for 10 minutes, at ${process.env.PANEL_URL}\n\nDidn't ask for it? Ignore this message.`);
    return true;
}

async function handle_logout(membership, now = new Date()) {
    if (!panel_enabled()) {
        return false;
    }
    const result = await graphql(queries.revokeSessions, { membership_id: membership.id, now: now.toISOString() });
    const count = result.data.update_panel_sessions.affected_rows;
    await audit(membership, 'logout_everywhere', { sessions: count, via: 'signal' });
    await reply(membership, count === 1 ? 'Signed out of 1 admin panel session.' : `Signed out of ${count} admin panel sessions.`);
    return true;
}

const STOP_PATTERN = /^\s*(stop|unsubscribe)\s*[.!]?\s*$/i;
const START_PATTERN = /^\s*(start|unstop|resubscribe)\s*[.!]?\s*$/i;

// Returns true when the message was STOP or START and has been handled.
async function handle_opt_out(membership, message) {
    if (typeof message !== 'string') {
        return false;
    }
    let value;
    if (STOP_PATTERN.test(message)) {
        value = true;
    } else if (START_PATTERN.test(message)) {
        value = false;
    } else {
        return false;
    }
    await graphql(queries.setOptOut, { id: membership.id, value });
    await reply(membership, value
        ? "You won't get announcements from now on. Reply START to get them again."
        : "You'll get announcements again. Reply STOP to turn them off.");
    return true;
}

module.exports = { handle_login, handle_logout, handle_opt_out, queries };
