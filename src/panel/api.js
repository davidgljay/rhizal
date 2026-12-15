// The panel's JSON API. Every handler runs for a signed-in member, checks the permission
// its area needs, talks to Hasura as role "panel" scoped to that member's community, and
// writes an audit event for anything that changes data or shows a member's details.
const { gql, bot } = require('./clients');
const tools = require('./script_tools');
const { audience_filter } = require('../models/announcement');

const MEMBER_FIELDS = ['name', 'informal_name', 'location'];
const STUCK_DAYS = 3;

class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

const AREAS = {
    members: ['onboarding', 'announcement'],
    member_edit: ['onboarding'],
    erase: ['announcement'],
    scripts: ['scripts'],
    announcements: ['announcement'],
    audit: ['announcement', 'scripts'],
};

function can(member, area) {
    return AREAS[area].some(p => (member.permissions || []).includes(p));
}

function need(ctx, area) {
    if (!can(ctx.member, area)) {
        throw new ApiError(403, "Your roles don't include this part of the panel.");
    }
}

function ident(ctx) {
    return { role: 'panel', community_id: ctx.member.community_id, membership_id: ctx.member.id };
}

function run(ctx, query, variables = {}) {
    return gql(query, variables, ident(ctx));
}

async function audit(ctx, action, target = {}, details = {}) {
    await run(ctx, `
mutation Audit($event: audit_events_insert_input!) {
    insert_audit_events_one(object: $event) { id }
}`, { event: {
        actor_name: ctx.member.name || null,
        action,
        target_type: target.type || null,
        target_id: target.id || null,
        target_label: target.label || null,
        details,
    } });
}

function text_field(value, label, max = 2000) {
    if (typeof value !== 'string' || !value.trim()) throw new ApiError(400, `${label} is required.`);
    if (value.length > max) throw new ApiError(400, `${label} is longer than ${max} characters.`);
    return value.trim();
}

function uuid(value) {
    if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) throw new ApiError(404, 'Not found');
    return value;
}

// ---- Who am I ----

async function me(ctx) {
    const data = await run(ctx, `query Me { communities { id name } }`);
    const areas = Object.keys(AREAS).filter(a => can(ctx.member, a));
    return {
        name: ctx.member.name,
        permissions: ctx.member.permissions,
        areas,
        community: data.communities[0] ? data.communities[0].name : '',
        session_expires_at: ctx.session.expires_at,
    };
}

// ---- Members ----

function member_filter(filter, now) {
    const where = [];
    if (filter === 'stuck') {
        where.push({ step: { _neq: 'done' } }, { created_at: { _lt: new Date(now - STUCK_DAYS * 86400000).toISOString() } });
    } else if (filter === 'week') {
        where.push({ created_at: { _gte: new Date(now - 7 * 86400000).toISOString() } });
    } else if (filter === 'opted_out') {
        where.push({ opted_out_announcements: { _eq: true } });
    }
    return { _and: where };
}

async function list_members(ctx, { query }) {
    need(ctx, 'members');
    const now = Date.now();
    const filter = ['stuck', 'week', 'opted_out'].includes(query.filter) ? query.filter : 'all';
    const where = member_filter(filter, now);
    if (query.q) {
        const q = '%' + String(query.q).slice(0, 60).replace(/[%_\\]/g, '') + '%';
        where._and.push({ _or: [{ name: { _ilike: q } }, { informal_name: { _ilike: q } }] });
    }
    const data = await run(ctx, `
query Members($where: memberships_bool_exp!, $stuck: memberships_bool_exp!, $week: memberships_bool_exp!, $opted: memberships_bool_exp!) {
    memberships(where: $where, order_by: {created_at: desc}, limit: 500) {
        id name informal_name created_at step permissions opted_out_announcements
        current_script { name script_json }
        messages_aggregate { aggregate { max { created_at } } }
    }
    all: memberships_aggregate { aggregate { count } }
    stuck: memberships_aggregate(where: $stuck) { aggregate { count } }
    week: memberships_aggregate(where: $week) { aggregate { count } }
    opted: memberships_aggregate(where: $opted) { aggregate { count } }
}`, { where, stuck: member_filter('stuck', now), week: member_filter('week', now), opted: member_filter('opted_out', now) });
    return {
        filter,
        counts: {
            all: data.all.aggregate.count,
            stuck: data.stuck.aggregate.count,
            week: data.week.aggregate.count,
            opted_out: data.opted.aggregate.count,
        },
        members: data.memberships.map(m => {
            let steps = null;
            try { steps = m.current_script ? Object.keys(JSON.parse(m.current_script.script_json)).length : null; } catch (e) { steps = null; }
            return {
                id: m.id,
                name: m.name || m.informal_name || 'No name yet',
                joined: m.created_at,
                step: m.step,
                script: m.current_script ? m.current_script.name : null,
                script_steps: steps,
                roles: m.permissions,
                opted_out: m.opted_out_announcements,
                last_contact: m.messages_aggregate.aggregate.max.created_at,
            };
        }),
    };
}

async function load_member(ctx, id) {
    const data = await run(ctx, `
query Member($id: uuid!) {
    memberships_by_pk(id: $id) {
        id name informal_name location profile created_at step permissions opted_out_announcements
        current_script { name }
        messages_aggregate { aggregate { max { created_at } } }
    }
}`, { id: uuid(id) });
    if (!data.memberships_by_pk) throw new ApiError(404, 'Member not found');
    return data.memberships_by_pk;
}

async function get_member(ctx, { params }) {
    need(ctx, 'members');
    const m = await load_member(ctx, params.id);
    await audit(ctx, 'member_viewed', { type: 'member', id: m.id, label: m.name });
    return {
        id: m.id, name: m.name, informal_name: m.informal_name, location: m.location, profile: m.profile,
        joined: m.created_at, step: m.step, script: m.current_script ? m.current_script.name : null,
        roles: m.permissions, opted_out: m.opted_out_announcements,
        last_contact: m.messages_aggregate.aggregate.max.created_at,
        can_edit: can(ctx.member, 'member_edit'), can_erase: can(ctx.member, 'erase'),
    };
}

async function update_member(ctx, { params, body }) {
    need(ctx, 'member_edit');
    const m = await load_member(ctx, params.id);
    const set = {};
    for (const f of MEMBER_FIELDS) {
        if (body[f] === undefined) continue;
        if (body[f] !== null && (typeof body[f] !== 'string' || body[f].length > 200)) throw new ApiError(400, `${f} is not valid.`);
        const value = body[f] === null ? null : body[f].trim() || null;
        if (value !== m[f]) set[f] = value;
    }
    if (Object.keys(set).length === 0) return { changed: [] };
    await run(ctx, `
mutation UpdateMember($id: uuid!, $set: memberships_set_input!) {
    update_memberships_by_pk(pk_columns: {id: $id}, _set: $set) { id }
}`, { id: m.id, set });
    // The log names the fields that changed, not their values.
    await audit(ctx, 'member_edited', { type: 'member', id: m.id, label: set.name || m.name }, { fields: Object.keys(set) });
    return { changed: Object.keys(set) };
}

async function message_member(ctx, { params, body }) {
    need(ctx, 'member_edit');
    const m = await load_member(ctx, params.id);
    const text = text_field(body.text, 'Message');
    await bot('/internal/dm', { community_id: ctx.member.community_id, membership_id: m.id, from_name: ctx.member.name, text });
    await audit(ctx, 'member_messaged', { type: 'member', id: m.id, label: m.name }, { length: text.length });
    return { sent: true };
}

async function restart_onboarding(ctx, { params }) {
    need(ctx, 'member_edit');
    const m = await load_member(ctx, params.id);
    await bot('/internal/restart-onboarding', { community_id: ctx.member.community_id, membership_id: m.id });
    await audit(ctx, 'onboarding_restarted', { type: 'member', id: m.id, label: m.name });
    return { restarted: true };
}

async function erase_member(ctx, { params, body }) {
    need(ctx, 'erase');
    const m = await load_member(ctx, params.id);
    if (m.id === ctx.member.id) throw new ApiError(400, "You can't erase yourself from the panel.");
    const expected = (m.name || '').trim().toLowerCase();
    if (!expected || String(body.confirm || '').trim().toLowerCase() !== expected) {
        throw new ApiError(400, "Type the member's name exactly to confirm.");
    }
    await audit(ctx, 'member_erased', { type: 'member', id: m.id, label: 'Erased member' });
    await bot('/internal/erase', { community_id: ctx.member.community_id, membership_id: m.id });
    return { erased: true };
}

// ---- Scripts ----

async function step_counts(ctx) {
    const data = await run(ctx, `
query StepCounts { memberships(limit: 20000) { step current_script_id } }`);
    const counts = {};
    for (const m of data.memberships) {
        if (!m.current_script_id) continue;
        const c = counts[m.current_script_id] = counts[m.current_script_id] || {};
        c[m.step] = (c[m.step] || 0) + 1;
    }
    return counts;
}

const SCRIPT_LABELS = {
    onboarding: 'Onboarding',
    group_thread: 'New group',
    name_request: 'Name request',
    announcement: 'Announcement',
};

async function list_scripts(ctx) {
    need(ctx, 'scripts');
    const data = await run(ctx, `
query Scripts { scripts(order_by: {name: asc}) { id name script_json updated_at community_id } communities { id onboarding_id group_script_id } }`);
    const counts = await step_counts(ctx);
    const community = data.communities[0] || {};
    return data.scripts.map(s => {
        let steps = 0;
        try { steps = Object.keys(JSON.parse(s.script_json)).length; } catch (e) { steps = 0; }
        const c = counts[s.id] || {};
        return {
            id: s.id,
            name: s.name,
            label: SCRIPT_LABELS[s.name] || s.name,
            steps,
            read_only: s.community_id !== ctx.member.community_id,
            role: s.id === community.onboarding_id ? 'onboarding' : s.id === community.group_script_id ? 'groups' : null,
            in_progress: Object.entries(c).filter(([k]) => k !== 'done').reduce((n, [, v]) => n + v, 0),
            updated_at: s.updated_at,
        };
    });
}

async function load_script(ctx, id) {
    const data = await run(ctx, `
query Script($id: uuid!) {
    scripts(where: {id: {_eq: $id}}) {
        id name script_json updated_at community_id
        versions(order_by: {version: desc}, limit: 30) { id version created_at author_name source note }
    }
}`, { id: uuid(id) });
    if (!data.scripts[0]) throw new ApiError(404, 'Script not found');
    return data.scripts[0];
}

async function get_script(ctx, { params }) {
    need(ctx, 'scripts');
    const s = await load_script(ctx, params.id);
    const script = JSON.parse(s.script_json);
    const counts = (await step_counts(ctx))[s.id] || {};
    return {
        id: s.id, name: s.name, label: SCRIPT_LABELS[s.name] || s.name,
        read_only: s.community_id !== ctx.member.community_id,
        yaml: tools.to_yaml(script), script, step_counts: counts,
        versions: s.versions, check: tools.validate(script),
    };
}

function parse_body_script(body) {
    if (typeof body.yaml !== 'string' || body.yaml.length > 200000) throw new ApiError(400, 'Send the script as YAML.');
    const parsed = tools.parse_yaml(body.yaml);
    if (parsed.error) return { error: parsed.error };
    return { script: parsed.script };
}

async function validate_script(ctx, { params, body }) {
    need(ctx, 'scripts');
    const s = await load_script(ctx, params.id);
    const parsed = parse_body_script(body);
    if (parsed.error) return { errors: [parsed.error], warnings: [], steps: [], removed_in_use: [] };
    const check = tools.validate(parsed.script);
    const counts = (await step_counts(ctx))[s.id] || {};
    return { ...check, removed_in_use: tools.removed_steps_in_use(parsed.script, counts), script: parsed.script };
}

async function simulate_script(ctx, { body }) {
    need(ctx, 'scripts');
    const parsed = parse_body_script(body);
    if (parsed.error) throw new ApiError(400, parsed.error);
    const vars = body.vars && typeof body.vars === 'object' ? body.vars : {};
    return tools.simulate(parsed.script, String(body.step ?? '0'), body.message ?? null, vars);
}

async function publish(ctx, s, script, { note, moves, source }) {
    if (s.community_id !== ctx.member.community_id) throw new ApiError(403, 'Shared system scripts are read-only here.');
    const check = tools.validate(script);
    if (check.errors.length) throw new ApiError(422, 'Fix the problems before publishing: ' + check.errors.join(' '));
    const counts = (await step_counts(ctx))[s.id] || {};
    const removed = tools.removed_steps_in_use(script, counts);
    const plan = moves && typeof moves === 'object' ? moves : {};
    for (const r of removed) {
        const to = plan[r.step];
        if (to === undefined || (String(to) !== 'done' && !Object.prototype.hasOwnProperty.call(script, String(to)))) {
            throw new ApiError(409, `${r.count} member(s) are on step ${r.step}, which this version removes. Choose a step to move them to.`);
        }
    }
    const json = JSON.stringify(script);
    const last = s.versions[0];
    const version = last ? last.version + 1 : 1;
    await run(ctx, `
mutation Publish($id: uuid!, $json: String!, $version: script_versions_insert_input!) {
    update_scripts(where: {id: {_eq: $id}}, _set: {script_json: $json}) { affected_rows }
    insert_script_versions_one(object: $version) { id }
}`, { id: s.id, json, version: {
        script_id: s.id, version, script_json: json, author_membership_id: ctx.member.id,
        author_name: ctx.member.name, source, note: typeof note === 'string' ? note.slice(0, 300) : null,
    } });
    for (const r of removed) {
        await run(ctx, `
mutation MoveStep($script_id: uuid!, $from: String!, $to: String!) {
    update_memberships(where: {current_script_id: {_eq: $script_id}, step: {_eq: $from}}, _set: {step: $to}) { affected_rows }
}`, { script_id: s.id, from: r.step, to: String(plan[r.step]) });
    }
    await audit(ctx, source === 'rollback' ? 'script_rolled_back' : 'script_published',
        { type: 'script', id: s.id, label: SCRIPT_LABELS[s.name] || s.name },
        { version, moved: removed.map(r => ({ from: r.step, to: String(plan[r.step]), count: r.count })) });
    return { version };
}

async function publish_script(ctx, { params, body }) {
    need(ctx, 'scripts');
    const s = await load_script(ctx, params.id);
    const parsed = parse_body_script(body);
    if (parsed.error) throw new ApiError(400, parsed.error);
    return publish(ctx, s, parsed.script, { note: body.note, moves: body.moves, source: 'panel' });
}

async function rollback_script(ctx, { params, body }) {
    need(ctx, 'scripts');
    const s = await load_script(ctx, params.id);
    const data = await run(ctx, `
query Version($script_id: uuid!, $version: Int!) {
    script_versions(where: {script_id: {_eq: $script_id}, version: {_eq: $version}}) { script_json }
}`, { script_id: s.id, version: parseInt(body.version, 10) || 0 });
    if (!data.script_versions[0]) throw new ApiError(404, 'Version not found');
    return publish(ctx, s, JSON.parse(data.script_versions[0].script_json),
        { note: `Rolled back to version ${body.version}`, moves: body.moves, source: 'rollback' });
}

// ---- Announcements ----

function clean_audience(a) {
    const kind = a && a.kind;
    if (kind === 'everyone' || kind === 'onboarded') return { kind };
    if (kind === 'permission' && ['announcement', 'onboarding', 'group_comms', 'scripts'].includes(a.permission)) return { kind, permission: a.permission };
    if (kind === 'joined_since' && typeof a.since === 'string' && !isNaN(Date.parse(a.since))) return { kind, since: a.since };
    throw new ApiError(400, 'Choose who gets the announcement.');
}

async function count_audience(ctx, audience) {
    const data = await run(ctx, `
query AudienceCount($where: memberships_bool_exp!) { memberships_aggregate(where: $where) { aggregate { count } } }`,
    { where: audience_filter(ctx.member.community_id, audience) });
    return data.memberships_aggregate.aggregate.count;
}

async function audience_preview(ctx, { body }) {
    need(ctx, 'announcements');
    const audience = clean_audience(body.audience);
    const data = await run(ctx, `
query OptedOut { memberships_aggregate(where: {opted_out_announcements: {_eq: true}}) { aggregate { count } } }`);
    return { count: await count_audience(ctx, audience), opted_out: data.memberships_aggregate.aggregate.count };
}

const ANNOUNCEMENT_FIELDS = 'id created_at text status audience scheduled_for started_at finished_at total sent_count failed_count source author { name }';

async function list_announcements(ctx) {
    need(ctx, 'announcements');
    const data = await run(ctx, `
query Announcements { announcements(order_by: {created_at: desc}, limit: 50) { ${ANNOUNCEMENT_FIELDS} } }`);
    return data.announcements.map(a => ({ ...a, author: a.author ? a.author.name : null }));
}

async function get_announcement(ctx, { params }) {
    need(ctx, 'announcements');
    const data = await run(ctx, `
query Announcement($id: uuid!) { announcements_by_pk(id: $id) { ${ANNOUNCEMENT_FIELDS} } }`, { id: uuid(params.id) });
    const a = data.announcements_by_pk;
    if (!a) throw new ApiError(404, 'Announcement not found');
    return { ...a, author: a.author ? a.author.name : null };
}

async function create_announcement(ctx, { body }) {
    need(ctx, 'announcements');
    const text = text_field(body.text, 'Announcement', 2000);
    const audience = clean_audience(body.audience);
    let scheduled_for = null;
    if (body.scheduled_for) {
        const t = Date.parse(body.scheduled_for);
        if (isNaN(t) || t < Date.now() - 60000) throw new ApiError(400, 'Pick a time in the future.');
        if (t > Date.now() + 90 * 86400000) throw new ApiError(400, 'Schedule within the next 90 days.');
        scheduled_for = new Date(t).toISOString();
    }
    const count = await count_audience(ctx, audience);
    if (count === 0) throw new ApiError(400, 'Nobody matches that audience.');
    if (parseInt(body.confirm_count, 10) !== count) {
        throw new ApiError(409, `The audience is now ${count} members. Type ${count} to confirm.`);
    }
    const data = await run(ctx, `
mutation CreateAnnouncement($object: announcements_insert_input!) { insert_announcements_one(object: $object) { id } }`,
    { object: { text, audience, total: count, author_id: ctx.member.id, source: 'panel', status: scheduled_for ? 'scheduled' : 'queued', scheduled_for } });
    const id = data.insert_announcements_one.id;
    await audit(ctx, scheduled_for ? 'announcement_scheduled' : 'announcement_started', { type: 'announcement', id, label: describe_audience(audience) },
        { recipients: count, scheduled_for });
    if (!scheduled_for) {
        await bot('/internal/announcements/send', { community_id: ctx.member.community_id, announcement_id: id });
    }
    return { id, count, scheduled_for };
}

function describe_audience(a) {
    if (a.kind === 'onboarded') return 'Finished onboarding';
    if (a.kind === 'permission') return `Role: ${a.permission}`;
    if (a.kind === 'joined_since') return `Joined since ${a.since.slice(0, 10)}`;
    return 'Everyone';
}

async function stop_announcement(ctx, { params }) {
    need(ctx, 'announcements');
    const a = await get_announcement(ctx, { params });
    const status = a.status === 'sending' ? 'stopping' : ['scheduled', 'queued'].includes(a.status) ? 'cancelled' : null;
    if (!status) throw new ApiError(409, 'This announcement has already finished.');
    await run(ctx, `
mutation StopAnnouncement($id: uuid!, $status: String!) { update_announcements_by_pk(pk_columns: {id: $id}, _set: {status: $status}) { id } }`,
    { id: a.id, status });
    await audit(ctx, status === 'stopping' ? 'announcement_stopped' : 'announcement_cancelled', { type: 'announcement', id: a.id, label: describe_audience(a.audience || {}) });
    return { status };
}

// ---- Audit log and access ----

const AUDIT_KINDS = {
    sign_ins: ['sign_in', 'login_code_sent', 'login_code_refused', 'logout', 'logout_everywhere', 'session_ended'],
    members: ['member_viewed', 'member_edited', 'member_messaged', 'onboarding_restarted', 'member_erased'],
    scripts: ['script_published', 'script_rolled_back'],
    announcements: ['announcement_started', 'announcement_scheduled', 'announcement_stopped', 'announcement_cancelled'],
};

async function list_audit(ctx, { query }) {
    need(ctx, 'audit');
    const kinds = AUDIT_KINDS[query.kind];
    const data = await run(ctx, `
query Audit($where: audit_events_bool_exp!) {
    audit_events(where: $where, order_by: {created_at: desc}, limit: 200) {
        id created_at actor_name action target_type target_label details
    }
}`, { where: kinds ? { action: { _in: kinds } } : {} });
    return data.audit_events;
}

async function access(ctx) {
    need(ctx, 'audit');
    const data = await run(ctx, `
query Access($now: timestamptz!) {
    group_threads(where: {permissions: {_neq: []}}) { id hashtag permissions }
    memberships(where: {_or: [{permissions: {_contains: ["announcement"]}}, {permissions: {_contains: ["onboarding"]}}, {permissions: {_contains: ["scripts"]}}, {permissions: {_contains: ["group_comms"]}}]}, order_by: {name: asc}) {
        id name permissions
    }
    panel_sessions(where: {revoked_at: {_is_null: true}, expires_at: {_gt: $now}}, order_by: {created_at: desc}) {
        id created_at last_seen_at user_agent membership_id
    }
}`, { now: new Date().toISOString() });
    const names = Object.fromEntries(data.memberships.map(m => [m.id, m.name]));
    return {
        role_groups: data.group_threads.map(g => ({
            role: (g.hashtag || '').replace(/^#/, ''),
            permissions: g.permissions,
            members: data.memberships.filter(m => g.permissions.every(p => m.permissions.includes(p))).map(m => m.name || 'No name yet'),
        })),
        sessions: data.panel_sessions.map(s => ({ ...s, name: names[s.membership_id] || 'A member', mine: s.id === ctx.session.id })),
    };
}

async function end_session(ctx, { params }) {
    need(ctx, 'audit');
    const id = uuid(params.id);
    const data = await run(ctx, `
mutation EndSession($id: uuid!, $now: timestamptz!) { update_panel_sessions_by_pk(pk_columns: {id: $id}, _set: {revoked_at: $now}) { id membership_id } }`,
    { id, now: new Date().toISOString() });
    if (!data.update_panel_sessions_by_pk) throw new ApiError(404, 'Session not found');
    await audit(ctx, 'session_ended', { type: 'session', id });
    return { ended: true };
}

async function logout(ctx, { body }) {
    if (body && body.everywhere) {
        await run(ctx, `
mutation LogoutAll($membership_id: uuid!, $now: timestamptz!) {
    update_panel_sessions(where: {membership_id: {_eq: $membership_id}, revoked_at: {_is_null: true}}, _set: {revoked_at: $now}) { affected_rows }
}`, { membership_id: ctx.member.id, now: new Date().toISOString() });
        await audit(ctx, 'logout_everywhere', {}, { via: 'panel' });
    } else {
        await run(ctx, `
mutation Logout($id: uuid!, $now: timestamptz!) { update_panel_sessions_by_pk(pk_columns: {id: $id}, _set: {revoked_at: $now}) { id } }`,
        { id: ctx.session.id, now: new Date().toISOString() });
        await audit(ctx, 'logout');
    }
    return { signed_out: true };
}

const routes = [
    ['GET', '/api/me', me],
    ['GET', '/api/members', list_members],
    ['GET', '/api/members/:id', get_member],
    ['PATCH', '/api/members/:id', update_member],
    ['POST', '/api/members/:id/message', message_member],
    ['POST', '/api/members/:id/restart-onboarding', restart_onboarding],
    ['POST', '/api/members/:id/erase', erase_member],
    ['GET', '/api/scripts', list_scripts],
    ['GET', '/api/scripts/:id', get_script],
    ['POST', '/api/scripts/:id/validate', validate_script],
    ['POST', '/api/scripts/:id/simulate', simulate_script],
    ['POST', '/api/scripts/:id/publish', publish_script],
    ['POST', '/api/scripts/:id/rollback', rollback_script],
    ['GET', '/api/announcements', list_announcements],
    ['POST', '/api/announcements', create_announcement],
    ['POST', '/api/announcements/preview', audience_preview],
    ['GET', '/api/announcements/:id', get_announcement],
    ['POST', '/api/announcements/:id/stop', stop_announcement],
    ['GET', '/api/audit', list_audit],
    ['GET', '/api/access', access],
    ['POST', '/api/sessions/:id/end', end_session],
    ['POST', '/api/logout', logout],
];

function match(method, path) {
    for (const [m, pattern, handler] of routes) {
        if (m !== method) continue;
        const a = pattern.split('/');
        const b = path.split('/');
        if (a.length !== b.length) continue;
        const params = {};
        let ok = true;
        for (let i = 0; i < a.length; i++) {
            if (a[i].startsWith(':')) params[a[i].slice(1)] = decodeURIComponent(b[i]);
            else if (a[i] !== b[i]) { ok = false; break; }
        }
        if (ok) return { handler, params };
    }
    return null;
}

module.exports = { match, routes, ApiError, can, AREAS, clean_audience, member_filter, describe_audience };
