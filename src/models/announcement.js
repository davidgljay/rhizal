// Announcements: who gets one, sending it with progress, stopping it part way, and
// starting scheduled ones when they're due. Message text is kept on the announcement
// row (the history the panel shows); per-recipient logs keep metadata only.
const { graphql } = require('../apis/graphql');
const Message = require('./message');

const SEND_DELAY_MS = 500;
const PROGRESS_EVERY = 10;
const running = new Set();

const queries = {
    get: `
query GetAnnouncement($id: uuid!) {
    announcements_by_pk(id: $id) {
        id
        text
        status
        audience
        community_id
        community { id bot_phone }
    }
}`,
    claim: `
mutation ClaimAnnouncement($id: uuid!, $now: timestamptz!) {
    update_announcements(where: {id: {_eq: $id}, status: {_eq: "queued"}}, _set: {status: "sending", started_at: $now}) {
        affected_rows
    }
}`,
    recipients: `
query AnnouncementRecipients($where: memberships_bool_exp!) {
    memberships(where: $where, order_by: {created_at: asc}) {
        id
        name
        informal_name
        user { phone }
    }
}`,
    status: `
query AnnouncementStatus($id: uuid!) {
    announcements_by_pk(id: $id) { status }
}`,
    progress: `
mutation AnnouncementProgress($id: uuid!, $set: announcements_set_input!) {
    update_announcements_by_pk(pk_columns: {id: $id}, _set: $set) { id status }
}`,
    insert: `
mutation InsertAnnouncement($object: announcements_insert_input!) {
    insert_announcements_one(object: $object) { id }
}`,
    due: `
mutation QueueDueAnnouncements($now: timestamptz!) {
    update_announcements(where: {status: {_eq: "scheduled"}, scheduled_for: {_lte: $now}}, _set: {status: "queued"}) {
        returning { id }
    }
}`,
    interrupted: `
mutation MarkInterrupted($now: timestamptz!) {
    update_announcements(where: {status: {_in: ["sending", "stopping"]}}, _set: {status: "interrupted", finished_at: $now}) {
        affected_rows
    }
}`,
};

// Turns a stored audience into a Hasura filter on memberships. Members who replied STOP
// are always left out.
function audience_filter(community_id, audience) {
    const where = [
        { community_id: { _eq: community_id } },
        { opted_out_announcements: { _eq: false } },
    ];
    const a = audience || { kind: 'everyone' };
    switch (a.kind) {
        case 'everyone':
            break;
        case 'onboarded':
            where.push({ step: { _eq: 'done' } });
            break;
        case 'permission':
            if (!a.permission) throw new Error('Audience needs a permission');
            where.push({ permissions: { _contains: [a.permission] } });
            break;
        case 'joined_since':
            if (!a.since || isNaN(Date.parse(a.since))) throw new Error('Audience needs a valid date');
            where.push({ created_at: { _gte: new Date(a.since).toISOString() } });
            break;
        default:
            throw new Error('Unknown audience: ' + a.kind);
    }
    return { _and: where };
}

function personalize(text, member) {
    const informal = member.informal_name || member.name || '';
    return String(text)
        .replace(/\{\{\s*informal_name\s*\}\}/g, informal)
        .replace(/\{\{\s*name\s*\}\}/g, member.name || informal);
}

async function recipients(community_id, audience) {
    const result = await graphql(queries.recipients, { where: audience_filter(community_id, audience) });
    return result.data.memberships.filter(m => m.user && m.user.phone);
}

async function set_progress(id, set) {
    await graphql(queries.progress, { id, set });
}

// Sends a queued announcement. Safe to call twice: only one caller claims it.
async function run(id, { delay = SEND_DELAY_MS, now = () => new Date() } = {}) {
    if (running.has(id)) return { skipped: true };
    running.add(id);
    try {
        const found = await graphql(queries.get, { id });
        const announcement = found.data.announcements_by_pk;
        if (!announcement || announcement.status !== 'queued') return { skipped: true };
        const claim = await graphql(queries.claim, { id, now: now().toISOString() });
        if (claim.data.update_announcements.affected_rows !== 1) return { skipped: true };

        const { community } = announcement;
        const list = await recipients(community.id, announcement.audience);
        await set_progress(id, { total: list.length });
        let sent = 0, failed = 0, stopped = false;
        for (let i = 0; i < list.length; i++) {
            if (i % PROGRESS_EVERY === 0 && i > 0) {
                await set_progress(id, { sent_count: sent, failed_count: failed });
                const status = await graphql(queries.status, { id });
                if (status.data.announcements_by_pk.status === 'stopping') {
                    stopped = true;
                    break;
                }
            }
            const member = list[i];
            const ok = await Message.send_tracked(community.id, member.id, member.user.phone, community.bot_phone,
                personalize(announcement.text, member), 'announcement', delay);
            if (ok) sent++; else failed++;
        }
        if (!stopped) {
            const status = await graphql(queries.status, { id });
            stopped = status.data.announcements_by_pk.status === 'stopping';
        }
        await set_progress(id, {
            sent_count: sent,
            failed_count: failed,
            status: stopped ? 'stopped' : 'sent',
            finished_at: now().toISOString(),
        });
        return { sent, failed, stopped, total: list.length };
    } finally {
        running.delete(id);
    }
}

async function create({ community_id, author_id, text, audience = { kind: 'everyone' }, source = 'signal', status = 'queued', scheduled_for = null }) {
    const result = await graphql(queries.insert, { object: { community_id, author_id, text, audience, source, status, scheduled_for } });
    return result.data.insert_announcements_one.id;
}

async function start_due(now = new Date()) {
    const result = await graphql(queries.due, { now: now.toISOString() });
    const ids = result.data.update_announcements.returning.map(r => r.id);
    for (const id of ids) {
        run(id).catch(err => console.error('Scheduled announcement failed:', err.message));
    }
    return ids;
}

async function mark_interrupted(now = new Date()) {
    const result = await graphql(queries.interrupted, { now: now.toISOString() });
    return result.data.update_announcements.affected_rows;
}

module.exports = { run, create, start_due, mark_interrupted, recipients, audience_filter, personalize, queries };
