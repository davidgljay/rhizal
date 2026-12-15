const { graphql } = require('../apis/graphql');
const RhizalParser = require('../helpers/rhizal_parser');
const { signal_timestamp } = require('./message');

class Script {
    constructor(script) {
        for (const key in script) {
            if (script.hasOwnProperty(key)) {
                this[key] = script[key];
            }
        }
        this.parser = new RhizalParser(script.script_json);
    }

    static async get(name) {
        const scriptData = await graphql(`
query GetScript($name:String!) {
    scripts(where: {name: {_eq:$name}}) {
        id
        name
        script_json
        vars_query
        targets_query
    }
}
`
        ,{ name });
        if (scriptData.data.scripts.length === 0) {
            return null
        }
        return new Script(scriptData.data.scripts[0]);
    }
    static async update(script_config) {
        const scriptData = await graphql(`
        mutation UpdateScript($community_id:uuid!, $name:String!, $script_json:String!) {
            update_scripts(
                where: {community_id: {_eq: $community_id}, name: {_eq: $name}},
                _set: {script_json: $script_json}
            ) {
                returning {
                    id
                    name
                    script_json
                    vars_query
                    targets_query
                }
            }
        }
        `
        ,{ community_id: script_config.community_id, name: script_config.name, script_json: script_config.script_json });
        return new Script(scriptData.data.update_scripts.returning[0]);
    }
    static async create(script_config) {
        const scriptData = await graphql(`
        mutation CreateScript($script_json:String!, $name:String!, $community_id:uuid!) {
            insert_scripts_one(object: {script_json: $script_json, name: $name, community_id: $community_id}) {
                id
                name
                script_json
                vars_query
                targets_query
            }
        }
        `
        ,{ script_json: script_config.script_json, name: script_config.name, community_id: script_config.community_id });
        return new Script(scriptData.data.insert_scripts_one);
    }

    static async init(id) {
        const scriptData = await graphql(`
query GetScript($id:uuid!) {
    scripts(where: {id: {_eq:$id}}) {
        id
        name
        script_json
        vars_query
        targets_query
    }
}
`
        ,{ id });

        const script = new Script(scriptData.data.scripts[0]);
        return script;
    }

    async get_vars(membership, message, signal_timestamp) {
        this.vars = {
            id: membership.id,
            phone: membership.user.phone,
            name: membership.name,
            bot_phone: membership.community.bot_phone,
            message: message || '',
            community_id: membership.community.id,
            signal_timestamp
        };
        if (this.vars_query) {
            const varsData = await graphql(this.vars_query, { membership_id: membership.id });
            this.vars = { ...this.vars, ...varsData.data.vars[0] };
        }

        return this.vars;
    }

    async get_targets() {
        try{
            const targetsData = await graphql({
                query: this.targets_query
            });
            this.targets = targetsData.data;
            return targetsData.data;    
        } catch (error) {
            if (error.message) {
                throw new Error(error.message);
            } else {
                throw new Error('Unknown error fetcthing target data');
            }
        }
    }

    async send(step) {
        return await this.parser.send(step, this.vars);
    }

    async receive(step, message) {
        return await this.parser.receive(step, this.vars, message)
    }

    // System scripts (such as "announcement") belong to the "system" community and are
    // shared by every community. Returns the number of scripts updated.
    static async update_system_script(name, script_json) {
        const result = await graphql(`
mutation UpdateSystemScript($name: String!, $script_json: String!) {
    update_scripts(
        where: {name: {_eq: $name}, community: {name: {_eq: "system"}}},
        _set: {script_json: $script_json}
    ) {
        affected_rows
    }
}`, { name, script_json });
        return result.data.update_scripts.affected_rows;
    }

    // Records a version of a script in its history, unless it matches the latest one.
    static async record_version(script_id, community_id, script_json, source = 'script-sync', author = {}) {
        const latest = await graphql(`
query LatestScriptVersion($script_id: uuid!) {
    script_versions(where: {script_id: {_eq: $script_id}}, order_by: {version: desc}, limit: 1) {
        version
        script_json
    }
}`, { script_id });
        const last = latest.data.script_versions[0];
        if (last && last.script_json === script_json) {
            return null;
        }
        const result = await graphql(`
mutation InsertScriptVersion($object: script_versions_insert_input!) {
    insert_script_versions_one(object: $object) { id version }
}`, { object: {
            script_id,
            community_id,
            script_json,
            version: last ? last.version + 1 : 1,
            source,
            author_membership_id: author.id || null,
            author_name: author.name || null,
        } });
        return result.data.insert_script_versions_one;
    }

    static async get_system_script(script_name) {
        const systemScriptQuery = `
query GetSystemScript($script_name: String!) {
    scripts(where: {name: {_eq: $script_name}, community: { name: {_eq: "system"}}}) {
        id
        name
        script_json
        vars_query
        targets_query
    }

}`;
        const systemScriptData = await graphql(systemScriptQuery, { script_name });
        if (systemScriptData.data.scripts.length === 0) {
            throw new Error(`System script ${script_name} not found`);
        }
        return new Script(systemScriptData.data.scripts[0]);
    }
}


module.exports = Script;