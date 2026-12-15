// Internal HTTP API the admin panel uses for anything that touches Signal or needs the
// bot's database access: sending messages, restarting onboarding, erasing a member and
// starting announcements. The panel never sees phone numbers or Signal IDs; it names
// members by membership id and the bot looks up where to send.
//
// Served on the bot's health port (not published outside the Docker network), and only
// when PANEL_INTERNAL_TOKEN is set. Every request must carry that token.
const crypto = require('crypto');
const { graphql } = require('../apis/graphql');
const Message = require('../models/message');
const Script = require('../models/script');
const Announcement = require('../models/announcement');

const MAX_BODY = 64 * 1024;
const MAX_TEXT = 2000;

const queries = {
    member: `
query PanelMember($id: uuid!) {
    memberships_by_pk(id: $id) {
        id
        name
        informal_name
        community_id
        user { id phone }
        community {
            id
            bot_phone
            onboarding { id name script_json vars_query targets_query }
        }
    }
}`,
    restart: `
mutation RestartOnboarding($id: uuid!, $script_id: uuid!) {
    update_memberships_by_pk(pk_columns: {id: $id}, _set: {current_script_id: $script_id, step: "0"}) { id }
}`,
    erase: `
mutation EraseMember($id: uuid!) {
    scrub_actor: update_audit_events(where: {actor_membership_id: {_eq: $id}}, _set: {actor_name: "Erased member"}) { affected_rows }
    scrub_target: update_audit_events(where: {target_id: {_eq: $id}}, _set: {target_label: "Erased member"}) { affected_rows }
    delete_messages(where: {_or: [{membership_id: {_eq: $id}}, {about_membership_id: {_eq: $id}}]}) { affected_rows }
    delete_memberships_by_pk(id: $id) { id }
}`,
    userMemberships: `
query UserMemberships($user_id: uuid!) {
    memberships_aggregate(where: {user_id: {_eq: $user_id}}) { aggregate { count } }
}`,
    deleteUser: `
mutation DeleteUser($user_id: uuid!) {
    delete_users(where: {id: {_eq: $user_id}}) { affected_rows }
}`,
    announcement: `
query PanelAnnouncement($id: uuid!) {
    announcements_by_pk(id: $id) { id community_id status }
}`,
};

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function token_ok(header) {
    const expected = process.env.PANEL_INTERNAL_TOKEN;
    if (!expected || typeof header !== 'string' || !header.startsWith('Bearer ')) {
        return false;
    }
    const given = Buffer.from(header.slice(7));
    const want = Buffer.from(expected);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
}

function read_json(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', chunk => {
            size += chunk.length;
            if (size > MAX_BODY) {
                reject(new HttpError(413, 'Request too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
            } catch (err) {
                reject(new HttpError(400, 'Invalid JSON'));
            }
        });
        req.on('error', reject);
    });
}

function clean_text(text) {
    if (typeof text !== 'string' || !text.trim()) {
        throw new HttpError(400, 'Message text is required');
    }
    if (text.length > MAX_TEXT) {
        throw new HttpError(400, `Message is longer than ${MAX_TEXT} characters`);
    }
    return text.trim();
}

// Loads a member and checks they belong to the community the panel session is for.
async function load_member(community_id, membership_id) {
    if (!community_id || !membership_id) {
        throw new HttpError(400, 'community_id and membership_id are required');
    }
    const result = await graphql(queries.member, { id: membership_id });
    const member = result.data.memberships_by_pk;
    if (!member || member.community_id !== community_id) {
        throw new HttpError(404, 'Member not found');
    }
    return member;
}

const routes = {
    // A direct message from a panel user to one member, in the same form as a Signal reply.
    async '/internal/dm'(body) {
        const member = await load_member(body.community_id, body.membership_id);
        const text = clean_text(body.text);
        const from = typeof body.from_name === 'string' && body.from_name.trim() ? body.from_name.trim() : 'an organizer';
        const ok = await Message.send_tracked(member.community.id, member.id, member.user.phone, member.community.bot_phone,
            `Message from ${from}: ${text}`, 'panel_dm', 500);
        if (!ok) throw new HttpError(502, 'Signal did not accept the message');
        return { sent: true };
    },

    // A notice to a panel user about their own account (for example a new sign-in).
    async '/internal/notify'(body) {
        const member = await load_member(body.community_id, body.membership_id);
        const ok = await Message.send_tracked(member.community.id, member.id, member.user.phone, member.community.bot_phone,
            clean_text(body.text), 'panel_notice', 0);
        return { sent: ok };
    },

    async '/internal/restart-onboarding'(body) {
        const member = await load_member(body.community_id, body.membership_id);
        const onboarding = member.community.onboarding;
        if (!onboarding) throw new HttpError(409, 'This community has no onboarding script');
        await graphql(queries.restart, { id: member.id, script_id: onboarding.id });
        const script = new Script(onboarding);
        await script.get_vars(member, '', Date.now());
        await script.send('0');
        return { restarted: true };
    },

    // Erases a member's data in this community: their membership, every message logged
    // to or about them, and their user record if no other community knows them. Audit
    // entries stay but name them as "Erased member".
    async '/internal/erase'(body) {
        const member = await load_member(body.community_id, body.membership_id);
        await graphql(queries.erase, { id: member.id });
        const others = await graphql(queries.userMemberships, { user_id: member.user.id });
        if (others.data.memberships_aggregate.aggregate.count === 0) {
            await graphql(queries.deleteUser, { user_id: member.user.id });
        }
        return { erased: true };
    },

    async '/internal/announcements/send'(body) {
        const result = await graphql(queries.announcement, { id: body.announcement_id });
        const a = result.data.announcements_by_pk;
        if (!a || a.community_id !== body.community_id) throw new HttpError(404, 'Announcement not found');
        if (a.status !== 'queued') throw new HttpError(409, 'Announcement is not waiting to send');
        Announcement.run(a.id).catch(err => console.error('Announcement failed:', err.message));
        return { started: true };
    },
};

// Returns true if the request was for the internal API (whether or not it succeeded).
async function handle_internal(req, res) {
    if (!req.url.startsWith('/internal/')) {
        return false;
    }
    const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
    };
    const route = routes[req.url.split('?')[0]];
    if (!process.env.PANEL_INTERNAL_TOKEN || !token_ok(req.headers.authorization)) {
        send(401, { error: 'unauthorized' });
        return true;
    }
    if (req.method !== 'POST' || !route) {
        send(404, { error: 'not found' });
        return true;
    }
    try {
        const body = await read_json(req);
        send(200, await route(body));
    } catch (err) {
        if (err instanceof HttpError) {
            send(err.status, { error: err.message });
        } else {
            console.error('Internal API error:', err.message || err);
            send(500, { error: 'internal error' });
        }
    }
    return true;
}

module.exports = { handle_internal, token_ok, routes, HttpError };
