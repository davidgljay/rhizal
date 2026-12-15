const Membership = require('../models/membership');
const Message = require('../models/message');
const Script = require('../models/script');
const Community = require('../models/community');
const GroupThread = require('../models/group_thread');
const Signal = require('../apis/signal');
const { graphql } = require('../apis/graphql');
const { bot_message_hashtag } = require('../helpers/hashtag_commands');
const { handle_opt_out } = require('./panel_commands');


const queries = {
    receiveMessageQuery: 
`query RecieveMessageQuery($bot_phone:String!, $phone:String!) {
    communities(where: {bot_phone: {_eq: $bot_phone}}) {
        id
        bot_phone
        onboarding {
            id
            name
            script_json
            vars_query
            targets_query
        }
    }
    users(where: {phone: {_eq: $phone}}) {
        id
        phone
    }
    memberships(where:{community:{bot_phone:{_eq: $bot_phone}},user:{phone:{_eq:$phone}}}, order_by: {created_at: desc}) {
        id
        step
        name
        permissions
        informal_name
        current_script {
            id
            name
            script_json
            vars_query
            targets_query
        }
        community {
            id
            bot_phone
        }
        user {
            id
            phone
        }
    }
}`,
    receiveGroupMessageQuery:
`query RecieveGroupMessageQuery($bot_phone:String!, $phone:String!) {
    communities(where: {bot_phone: {_eq: $bot_phone}}) {
        id
        group_script_id
        bot_phone
        group_threads {
            group_id
            hashtag
        }
    }
    memberships(where:{community:{bot_phone:{_eq: $bot_phone}},user:{phone:{_eq:$phone}}}, order_by: {created_at: desc}) {
        id
        step
        name
        permissions
        informal_name
        current_script {
            id
            name
            script_json
            vars_query
            targets_query
        }
        community {
            id
            bot_phone
        }
        user {
            id
            phone
        }
    }
}`,
    replyQuery:
`query ReplyQuery($bot_phone:String!, $phone:String!, $signal_timestamp:bigint!) {
    memberships(where:{community:{bot_phone:{_eq: $bot_phone}},user:{phone:{_eq:$phone}}}, order_by: {created_at: desc}) {
        id
        permissions
        name
        community_id
    }
    messages(where: {signal_timestamp: {_eq: $signal_timestamp}, community:{bot_phone:{_eq: $bot_phone}}}) {
        id
        about_membership {
            id
            user {
                phone
            }
        }
    }
}`,

get_group_role_query: `
query GetGroupRole($group_id: String!) {
group_threads(where: {group_id: {_eq: $group_id}}) {
    id
    role
    community_id
}
}`,

get_permissions_groups_query: `
query GetPermissionsGroups($bot_phone:String!) {
    group_threads(where: {community:{bot_phone:{_eq: $bot_phone}}, permissions: {_neq: []}}) {
        group_id
        permissions
    }
    memberships(where: {community:{bot_phone:{_eq: $bot_phone}}}) {
        id
        permissions
        user {
            phone
        }
        community {
            id
            bot_phone
        }
    }
}
`,
nameRequestScriptQuery: `
query GetNameRequestScript($name:String!, $bot_phone:String!) {
    scripts(where: {name: {_eq: $name}, community:{bot_phone:{_eq: $bot_phone}}}) {
        id
        name
        script_json
        vars_query
        targets_query
        community {
            id
            bot_phone
            onboarding {
                id
            }
        }
    }
}`
}


export async function receive_message(sender, recipient, message, sent_time, sender_name) {
    if (!message) {
        return;
    }
    const results = await graphql(queries.receiveMessageQuery, { bot_phone: recipient, phone: sender });
    const community = results.data.communities.length > 0 ? results.data.communities[0] : null;
    const user = results.data.users.length > 0 ? results.data.users[0] : null;
    let membership = results.data.memberships.length > 0 ? results.data.memberships[0] : null;
    if (!community) {
        return;
    }
    if (!membership) {
        membership = await new_member(sender, community, message, user, sent_time);
        // await Message.create(community.id, membership.id, message, sent_time, true);
        return;
    }
    // await Message.create(community.id, membership.id, '', sent_time, true);
    if (await handle_opt_out(membership, message)) {
        return;
    }
    if (message.match(/#[\w]+/)) {
        const hashtag = message.match(/#[\w]+/)[0];
        const command_triggered = await bot_message_hashtag(hashtag, membership, community, message);
        if (command_triggered) {
            return;
        }
    }
    if (membership.step == 'done') {
        await no_script_message(membership, community, message);
        return;
    }
    let script = null;
    if (membership.current_script) {
        script = new Script(membership.current_script);
    } else {
        script = new Script(community.onboarding);
    }
    await script.get_vars(membership, message, sent_time);
    await script.receive(membership.step, message);
    return;
}

export async function receive_group_message(internal_group_id, message, from_phone, bot_phone, sender_name, sent_time) {
    const group_id = Buffer.from(internal_group_id).toString('base64');
    const response = await graphql(queries.receiveGroupMessageQuery, { bot_phone, phone: from_phone });
    const community = response.data.communities.length > 0 ? response.data.communities[0] : null;
    let membership = response.data.memberships.length > 0 ? response.data.memberships[0] : null;
    if (!community) {
        return;
    }
    // Ignore people who aren't members, or who lack group_comms permission.
    if (!membership || !membership.permissions || !membership.permissions.includes('group_comms')) {
        return;
    }
    const group_thread = await GroupThread.find_or_create_group_thread(group_id, community.id);



    if (message && message.includes('#leave')) {
        await GroupThread.leave_group(group_id, bot_phone);
        return;
    }
    const hashtags = message ? message.match(/#[\w]+/g) : null;
    //Check if the message includes a hashtag command, if so execute it.
    if (hashtags && hashtags.length > 0) {
        const hashtag = hashtags[0];
        const command_triggered = await bot_message_hashtag(hashtag, membership, community, message, group_thread);
        if (command_triggered) {
            return;
        }
    }

    if (group_thread.step !== 'done') {
        await GroupThread.run_script(group_thread, {user: {phone: from_phone}, community}, message, sent_time);
        return;
    }

    if (!hashtags) { //Ignore all messages without a hashtag
        return;
    }

    //Relay message to groups whose hashtags are listed
    const community_hashtags = group_thread.community.group_threads;
    if (!community_hashtags || !membership.permissions.includes('group_comms')) {
        return;
    }
    for (const ht of community_hashtags) {
        if (hashtags.includes(ht.hashtag)) {
            const expanded_message = `Message relayed from ${sender_name} in ${group_thread.hashtag}: ${message}`;
            await Message.send(null, null, 'group.' + ht.group_id, bot_phone, expanded_message, false);
            await Signal.emoji_reaction(from_phone, bot_phone, sent_time, '📤', group_id );
        }
    }

    return;
}

export async function receive_reply(message, from_phone, bot_phone, reply_to_timestamp, sent_time, sender_name) {
    // Get replyQuery from GraphQL
    const response = await graphql(queries.replyQuery, { phone: from_phone, bot_phone, signal_timestamp: reply_to_timestamp });
    const membership = response.data.memberships.length > 0 ? response.data.memberships[0] : null;
    const reply_to = response.data.messages.length > 0 && response.data.messages[0].about_membership ? response.data.messages[0].about_membership.user.phone : null;
    if (!reply_to || !membership) {
        //TODO: Looks like we need to save messages in order to manage reply handling. Crap. So JUST timestamp and about_member? And it can presumably by purged eventually though that's tricky...
        // If no reply_to or membership is not an admin, return
        return;
    }
    if (!membership.permissions.includes('onboarding')) {
        // Treat as a normal message
        receive_message(from_phone, bot_phone, message, sent_time, sender_name);
        return;
    }
    const about_member_phone = response.data.messages[0].about_membership.user.phone;
    const expandedMessage = `Message from ${membership.name}: ${message}`;

    // Relay message to the member that the admin received a message about
    await Message.send(membership.community_id, membership.id, about_member_phone, bot_phone, expandedMessage, false);
    
}



export async function new_member_joined_group(bot_phone, user_phone, permissions) {
    const nameRequestScriptResult = await graphql(queries.nameRequestScriptQuery, { 
        name: 'name_request', 
        bot_phone
    });
    if (nameRequestScriptResult.data.scripts.length === 0) {
        return new Error('Name request script not found');
    }
    const community = nameRequestScriptResult.data.scripts[0].community;
    let nameRequestScript = null;
    if (nameRequestScriptResult.data.scripts.length > 0) {
        nameRequestScript = new Script(nameRequestScriptResult.data.scripts[0]);
    }
    const membership = await Membership.create(user_phone, community, null);
    await Membership.update_permissions(membership.id, permissions);
    await Membership.set_variable(membership.id, 'current_script_id', nameRequestScript.id);
    await Membership.set_variable(membership.id, 'step', '0');
    await nameRequestScript.get_vars(membership, '', Date.now());
    await nameRequestScript.send('0');
    return membership;
}


// Audits run one at a time per bot. A join/leave event that arrives while an
// audit is running queues exactly one more run, so no change is missed and two
// runs never create the same membership twice.
const running_audits = {};

export async function group_join_or_leave(bot_phone) {
    const state = running_audits[bot_phone];
    if (state) {
        state.rerun = true;
        return state.promise;
    }
    const entry = { rerun: false };
    running_audits[bot_phone] = entry;
    entry.promise = (async () => {
        try {
            do {
                entry.rerun = false;
                await audit_group_permissions(bot_phone);
            } while (entry.rerun);
        } finally {
            delete running_audits[bot_phone];
        }
    })();
    return entry.promise;
}

// Signal may list a member by phone number instead of by UUID. Rhizal keys users by UUID,
// so convert any phone number through the bot's contacts. Returns null if it can't.
function to_member_uuid(member, contacts) {
    if (typeof member !== 'string' || member.length === 0) {
        return null;
    }
    if (member.startsWith('+')) {
        return contacts[member] || null;
    }
    return member;
}

function unique(list) {
    return [...new Set(list)];
}

// Recompute every member's permissions from the role groups they are in.
//
// If a group's member list can't be read, the permissions that group grants are left
// exactly as they are (nobody gains or loses them on this run), and every other group is
// still applied, so one unreadable group can't stop someone being removed from another.
async function audit_group_permissions(bot_phone) {
    const result = await graphql(queries.get_permissions_groups_query, { bot_phone });
    const member_permissions = {};
    const new_members = [];
    const held_permissions = new Set();
    const memberships = result.data.memberships || [];
    const registered_members = memberships.map(m => m.user.phone);
    const contacts = await Signal.get_contacts(bot_phone);
    for (const group of result.data.group_threads) {
        let group_info;
        try {
            group_info = await Signal.get_group_info(bot_phone, group.group_id);
        } catch (err) {
            group_info = err instanceof Error ? err : new Error(String(err));
        }
        if (group_info instanceof Error || !group_info || !Array.isArray(group_info.members)) {
            console.error('Could not read members of a role group; leaving its permissions unchanged this run:', group_info instanceof Error ? group_info.message : 'no member list');
            (group.permissions || []).forEach(p => held_permissions.add(p));
            continue;
        }
        for (const member of group_info.members) {
            const member_uuid = to_member_uuid(member, contacts);
            if (!member_uuid) {
                console.error('Skipping a role group member whose Signal ID could not be resolved');
                continue;
            }
            member_permissions[member_uuid] = unique((member_permissions[member_uuid] || []).concat(group.permissions || []));
            if (!registered_members.includes(member_uuid)) {
                new_members.push(member_uuid);
            }
        }
    }
    // Create new memberships for the new members
    for (const member of unique(new_members)) {
        await new_member_joined_group(bot_phone, member, member_permissions[member]);
    }
    // Update the existing memberships with the new permissions
    for (const member of memberships) {
        const membership = new Membership(member);
        const current = membership.permissions || [];
        const kept = current.filter(p => held_permissions.has(p));
        const computed = (member_permissions[member.user.phone] || []).filter(p => !held_permissions.has(p));
        const target = unique(computed.concat(kept));
        if (target.length === 0) {
            if (current.length > 0) {
                await Membership.update_permissions(membership.id, []);
            }
            continue;
        }
        const updateResult = await Membership.update_permissions(membership.id, target);
        if (updateResult && updateResult.oldPermissions && updateResult.newPermissions) {
            const newPermissions = updateResult.newPermissions.filter(
                perm => !updateResult.oldPermissions.includes(perm)
            );
            for (const permission of newPermissions) {
                await Message.send_permission_message(membership, permission);
            }
        }
    }
}

export async function new_member(phone, community, message, user, sent_time) {
    const membership = await Membership.create(phone, community, user);
    const script = new Script(community.onboarding);
    await script.get_vars(membership, message, sent_time);
    await script.send('0');
    return membership;
}

export async function no_script_message(membership, community, message) {
    const relayMessage = `Message relayed from ${membership.name}: "${message}" Reply to respond.`;
    await Message.send_to_permission(community.id, membership.id, relayMessage, 'onboarding');
    return;
}
