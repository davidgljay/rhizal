const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const Community = require('../models/community');
const Script = require('../models/script');
const readline = require('readline');
const Membership = require('../models/membership');
const Message = require('../models/message');
const GroupThread = require('../models/group_thread');
const WebSocket = require('ws');
const { graphql } = require('../apis/graphql');

async function initial_message() {
    console.log("Thank you for trying out Rhizal!");
    console.log("");
    console.log("This initialization script will set up Rhizal's data stores and configure settings for your organization.");
    console.log("");
    console.log("In the /scripts_config directory there are a series of yaml files. Most of them are scripts, you can modify them to modify how Rhizal will respond as people engage with it. See the documentation on Github for more information.");
    console.log("");
    console.log("There is also a file called community_config.yml. This Includes information about your organization and the number that Rhizal will use to establish a Signal account.");
    console.log("");
    console.log("Please edit this file to set a number where you can receive text messages. It should NOT be a number already associated with an account on Signal, as this could wind up disrupting your other communications.");
    console.log("");
    console.log("Once you have saved this file with a proper number and other information, press any key to continue.");

    await new Promise((resolve) => {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.once('data', () => {
            process.stdin.setRawMode(false);
            process.stdin.pause();
            resolve();
        });
    });
}

const get_community_config = function () {
    const community_config_yaml = fs.readFileSync(path.join(__dirname, '../../scripts_config', 'community_config.yml'), 'utf8');
    let community_config;
    try {
        community_config = yaml.load(community_config_yaml).community;
    } catch (error) {
        console.error('Error loading community config yaml:', error);
        throw new Error('Error loading community config yaml');
    }
    return community_config;
}


const create_or_update_community = async function () {
    const community_config = get_community_config();
    const community = await Community.get(community_config.bot_phone);
    if (community) {
        return await Community.update(community_config);
    } else {
        return await Community.create(community_config);
    }
}

const create_or_update_script = async function (script_config) {
    const script = await Script.get(script_config.name);
    if (script) {
        return await Script.update(script_config);
    } else {
        return await Script.create(script_config);
    }
}

const update_community_and_scripts = async function () {
    const community = await create_or_update_community();
    const onboarding_script_yaml = fs.readFileSync(path.join(__dirname, '../../scripts_config', 'onboarding.yml'), 'utf8');
    let onboarding_script;
    try {
        onboarding_script = yaml.load(onboarding_script_yaml);
    } catch (error) {
        console.error('Error loading onboarding script yaml:', error);
        throw new Error('Error loading onboarding script yaml');
    }
    const onboarding_script_config = {
        name: 'onboarding',
        community_id: community.id,
        script_json: JSON.stringify(onboarding_script)
    };
    const onboarding_script_result = await create_or_update_script(onboarding_script_config);
    const group_script_yaml = fs.readFileSync(path.join(__dirname, '../../scripts_config', 'group_thread.yml'), 'utf8');
    let group_script;
    try {
        group_script = yaml.load(group_script_yaml);
    } catch (error) {
        console.error('Error loading group script yaml:', error);
        throw new Error('Error loading group script yaml');
    }
    const group_script_config = {
        name: 'group_thread',
        community_id: community.id,
        script_json: JSON.stringify(group_script)
    };
    const group_script_result = await create_or_update_script(group_script_config);
    
    // Create or update name_request script
    const name_request_script_yaml = fs.readFileSync(path.join(__dirname, '../../scripts_config', 'name_request.yml'), 'utf8');
    let name_request_script;
    try {
        name_request_script = yaml.load(name_request_script_yaml);
    } catch (error) {
        console.error('Error loading name_request script yaml:', error);
        throw new Error('Error loading name_request script yaml');
    }
    const name_request_script_config = {
        name: 'name_request',
        community_id: community.id,
        script_json: JSON.stringify(name_request_script)
    };
    const name_request_result = await create_or_update_script(name_request_script_config);
    
    // Keep the shared announcement script in step with scripts_config, too.
    const announcement_script_yaml = fs.readFileSync(path.join(__dirname, '../../scripts_config', 'announcement_script.yml'), 'utf8');
    let announcement_script;
    try {
        announcement_script = yaml.load(announcement_script_yaml);
    } catch (error) {
        console.error('Error loading announcement script yaml:', error);
        throw new Error('Error loading announcement script yaml');
    }
    if (announcement_script) {
        await Script.update_system_script('announcement', JSON.stringify(announcement_script));
    }

    await Community.update_community_scripts(community.id, onboarding_script_result.id, group_script_result.id);
    await record_script_versions(community.id, [onboarding_script_result, group_script_result, name_request_result]);
    await sync_role_permissions(community.id);
    console.log('Community and scripts updated');
    return community;
}

// Keeps the admin panel's version history in step with scripts loaded from YAML.
const record_script_versions = async function (community_id, scripts) {
    for (const script of scripts) {
        if (!script || !script.id) continue;
        try {
            await Script.record_version(script.id, community_id, script.script_json, 'script-sync');
        } catch (error) {
            console.error(`Could not record a version of ${script.name}:`, error.message);
        }
    }
}

// Role groups get their permissions from access_levels when they're created. When the
// config changes later (for example adding the "scripts" permission to admins), update
// the existing role groups to match; the next permission audit applies it to members.
const sync_role_permissions = async function (community_id) {
    const community_config = get_community_config();
    const levels = community_config.access_levels || {};
    for (const role_name of Object.keys(levels)) {
        const permissions = Array.isArray(levels[role_name]) ? levels[role_name] : [];
        if (permissions.length === 0) continue;
        await graphql(`
mutation SyncRolePermissions($community_id: uuid!, $hashtag: String!, $permissions: [String!]!) {
    update_group_threads(where: {community_id: {_eq: $community_id}, hashtag: {_eq: $hashtag}, permissions: {_neq: []}}, _set: {permissions: $permissions}) {
        affected_rows
    }
}`, { community_id, hashtag: '#' + role_name, permissions });
    }
}

const set_admin = async function (community, rhizal_username) {
    // Ask for a phone number to be entered via the console that will serve as an administrator for Rhizal.
    let admin_phone = await new Promise((resolve, reject) => {

        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });
        console.log("================================================");
        console.log("Please enter a phone number to set as administrator for Rhizal.");
        console.log("Include the country code with no punctuation (e.g. +1234567890).");
        console.log("This number will be notified when new people register and will be able to assign roles to others.");
        console.log("================================================");

        rl.question('Please enter a phone number: ', (phone) => {
            rl.close();
            if (!phone || !phone.trim()) {
                console.error('No phone number entered.');
                return reject(new Error('No phone number entered.'));
            }
            resolve(phone.trim());
        });
    });
    let admin_name = await new Promise((resolve, reject) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });
        rl.question('Ocassionally Rhizal will refer to you by name to others. What name would you like to use? ', (name) => {
            rl.close();
            if (!name || !name.trim()) {
                console.error('No name entered.');
                return reject(new Error('No name entered.'));
            }
            resolve(name.trim());
        });
    });
    console.log('Please send a signal message to username: ' + rhizal_username + ' to be added as an admin.');
    const admin_membership = await new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://signal-cli:8080/v1/receive/' + community.bot_phone);
        ws.on('message', async (data) => {
            const message = JSON.parse(data);
            if (!message.envelope.dataMessage) {
                return;
            }
            const admin_phone = message.envelope.sourceUuid;
            const admin_membership = await Membership.create_admin(admin_phone, community);
            ws.close();
            resolve(admin_membership);
        });
        ws.on('error', (err) => {
            reject(new Error('WebSocket error:', err));
        });
    });

    console.log('Admin membership created with id:', admin_membership.id);
    console.log('Admin name set to:', admin_name);
    // Set the variable via Membership.set_variable
    await Membership.set_variable(admin_membership.id, "name", admin_name);
    return {admin_phone, admin_id: admin_membership.id};
}

const init_access_groups = async function (community, admin_phone) {
    const community_config = get_community_config();

    for (const role_name of Object.keys(community_config.access_levels)) {
        const group_name = `${community.name} rhizal ${role_name}`
        console.log(`Creating ${role_name} group: ${group_name}`);
        try {
            await GroupThread.create_group_and_invite(
                group_name, 
                community.bot_phone, 
                admin_phone,
                community_config.access_levels[role_name],
                community,
                true,
                role_name,
                community_config.role_group_disappearing_seconds ?? GroupThread.ROLE_GROUP_EXPIRATION_SECONDS
            );
        } catch (error) {
            console.error('Error creating group:', error);
            break;
        }
    }
}

module.exports = {
    initial_message,
    update_community_and_scripts,
    create_or_update_community,
    create_or_update_script,
    init_access_groups,
    sync_role_permissions,
    record_script_versions,
    set_admin
}

