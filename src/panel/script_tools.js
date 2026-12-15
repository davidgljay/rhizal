// Checks a script before it's published and runs it in a dry-run chat. Mirrors what
// helpers/rhizal_parser.js accepts, so a script that passes here runs there.
const yaml = require('js-yaml');
const RhizalParser = require('../helpers/rhizal_parser');

const ACTIONS = ['step', 'save_message', 'set_variable', 'set_group_variable', 'set_message_type',
    'send_announcement', 'send_permission_message', 'if'];
const BUILT_IN_VARS = ['id', 'phone', 'name', 'bot_phone', 'message', 'community_id', 'signal_timestamp',
    'informal_name', 'location', 'profile', 'email', 'hashtag', 'group_id'];
const REGEX_CALL = /regex\(([^,]+), ([^)]+)\)/;

function parse_yaml(text) {
    let script;
    try {
        script = yaml.load(text, { schema: yaml.JSON_SCHEMA });
    } catch (err) {
        return { error: `The YAML doesn't parse: ${err.reason || err.message}${err.mark ? ` (line ${err.mark.line + 1})` : ''}` };
    }
    if (!script || typeof script !== 'object' || Array.isArray(script)) {
        return { error: 'A script is a list of steps: 0:, 1:, and so on.' };
    }
    return { script };
}

function to_yaml(script) {
    return yaml.dump(script, { lineWidth: 100, noRefs: true });
}

function check_regex(where, expr, errors) {
    const m = String(expr).match(REGEX_CALL);
    if (!m) {
        errors.push(`${where}: write regex(variable, /pattern/), with a space after the comma.`);
        return;
    }
    const pattern = m[2].trim();
    if (pattern.startsWith('/')) {
        if (!pattern.endsWith('/') || pattern.length < 2) {
            errors.push(`${where}: the pattern ${pattern} must start and end with / (flags such as /i are not supported; matching already ignores case).`);
            return;
        }
        try {
            new RegExp(pattern.slice(1, -1));
        } catch (err) {
            errors.push(`${where}: the pattern ${pattern} is not a valid regular expression (${err.message}).`);
        }
    }
}

function check_condition(where, cond, errors) {
    if (cond && typeof cond === 'object') {
        const list = cond.or || cond.and;
        if (!Array.isArray(list)) {
            errors.push(`${where}: a condition object needs an "or" or "and" list.`);
            return;
        }
        list.forEach((c, i) => check_condition(`${where} (${cond.or ? 'or' : 'and'} item ${i + 1})`, c, errors));
        return;
    }
    if (typeof cond !== 'string' || !cond.trim()) {
        errors.push(`${where}: the condition is empty.`);
        return;
    }
    if (cond.includes('regex(')) {
        check_regex(where, cond, errors);
    }
}

function action_list(value) {
    if (value === undefined || value === null) return [];
    return Array.isArray(value) ? value : [value];
}

// Returns { errors, warnings, steps } where steps summarises each step for the editor.
function validate(script) {
    const errors = [];
    const warnings = [];
    const steps = [];
    if (!script || typeof script !== 'object' || Array.isArray(script)) {
        return { errors: ['A script is a list of steps: 0:, 1:, and so on.'], warnings, steps };
    }
    const names = Object.keys(script).map(String);
    if (!names.includes('0')) {
        errors.push('There is no step 0, so the script has nowhere to start.');
    }
    const set_vars = new Set();
    const walk = (step, actions, where, targets) => {
        for (const action of actions) {
            if (!action || typeof action !== 'object' || Array.isArray(action)) {
                errors.push(`${where}: each action must be a single "key: value" entry.`);
                continue;
            }
            const keys = Object.keys(action);
            const key = keys[0];
            if (key === 'if') {
                check_condition(`${where}, if`, action.if, errors);
                if (action.then !== undefined && !Array.isArray(action.then)) {
                    errors.push(`${where}: "then" must be a list (start each action with "- ").`);
                }
                walk(step, action_list(action.then), `${where}, then`, targets);
                walk(step, action_list(action.else), `${where}, else`, targets);
                continue;
            }
            if (keys.length > 1) {
                warnings.push(`${where}: only "${key}" runs; put "${keys.slice(1).join('", "')}" in its own list item.`);
            }
            if (key.startsWith('send_to_')) {
                if (!action[key] || typeof action[key] !== 'object' || typeof action[key].preamble !== 'string') {
                    errors.push(`${where}: ${key} needs a preamble.`);
                }
                continue;
            }
            if (!ACTIONS.includes(key)) {
                errors.push(`${where}: "${key}" is not an action Rhizal knows.`);
                continue;
            }
            if (key === 'step') {
                const target = String(action.step);
                targets.push(target);
                if (target !== 'done' && !names.includes(target)) {
                    errors.push(`${where}: goes to step ${target}, which doesn't exist.`);
                }
            }
            if (key === 'set_variable' || key === 'set_group_variable') {
                const v = action[key];
                if (!v || typeof v.variable !== 'string' || v.value === undefined) {
                    errors.push(`${where}: ${key} needs a variable and a value.`);
                } else {
                    set_vars.add(v.variable);
                    if (String(v.value).includes('regex(')) check_regex(where, v.value, errors);
                }
            }
            if (key === 'set_message_type' && (!action[key] || typeof action[key].type !== 'string')) {
                errors.push(`${where}: set_message_type needs a type.`);
            }
        }
    };
    for (const name of names) {
        const step = script[name];
        const where = `Step ${name}`;
        const summary = { step: name, messages: 0, goes_to: [] };
        if (!step || typeof step !== 'object') {
            errors.push(`${where} is empty.`);
            steps.push(summary);
            continue;
        }
        if (step.send !== undefined) {
            if (!Array.isArray(step.send) || step.send.some(m => typeof m !== 'string')) {
                errors.push(`${where}: "send" must be a list of messages.`);
            } else {
                summary.messages = step.send.length;
            }
        }
        if (step.on_receive === undefined) {
            warnings.push(`${where} has no on_receive, so a reply there causes an error.`);
        } else {
            walk(name, action_list(step.on_receive), where, summary.goes_to);
        }
        steps.push(summary);
    }
    const known = new Set([...BUILT_IN_VARS, ...set_vars]);
    for (const name of names) {
        const sends = script[name] && Array.isArray(script[name].send) ? script[name].send : [];
        for (const text of sends) {
            for (const m of String(text).matchAll(/{{(\w+)}}/g)) {
                if (!known.has(m[1])) {
                    warnings.push(`Step ${name}: {{${m[1]}}} isn't set anywhere, so it will show as written.`);
                }
            }
        }
    }
    return { errors, warnings, steps };
}

// Steps that members are on now but that the new version removes.
function removed_steps_in_use(new_script, step_counts) {
    const keep = new Set(Object.keys(new_script || {}).map(String));
    return Object.entries(step_counts || {})
        .filter(([step, count]) => count > 0 && step !== 'done' && !keep.has(step))
        .map(([step, count]) => ({ step, count }));
}

// Runs one turn of a script without touching Signal or the database. With message null,
// shows what the bot sends on entering `step`; otherwise feeds `message` as the reply.
async function simulate(script, step, message, vars = {}) {
    const parser = new RhizalParser(JSON.stringify(script));
    const events = [];
    const state = { step: String(step), vars: { name: 'Sam', ...vars, id: 'test-member', community_id: 'test', bot_phone: 'bot', phone: 'tester', signal_timestamp: 1 } };
    parser.send_message = async (c, id, to, from, text) => { events.push({ kind: 'bot', text }); };
    parser.set_variable = async (id, variable, value) => {
        if (variable === 'step') { state.step = String(value); return; }
        events.push({ kind: 'note', text: `Saves ${variable} = ${value === null ? '(nothing)' : value}` });
    };
    parser.set_group_variable = async (id, variable, value) => {
        if (variable === 'step') { state.step = String(value); return; }
        events.push({ kind: 'note', text: `Saves group ${variable} = ${value}` });
    };
    parser.send_to_permission = async (c, id, text, permission) => { events.push({ kind: 'note', text: `Relays to ${permission} group: ${text}` }); };
    parser.save_message = async () => { events.push({ kind: 'note', text: 'Saves the message' }); };
    parser.set_message_type = async () => {};
    parser.send_announcement = async () => { events.push({ kind: 'note', text: 'Would send the announcement to everyone' }); };
    parser.send_permission_message = async () => {};
    try {
        if (message === null || message === undefined) {
            await parser.send(state.step, state.vars);
        } else {
            state.vars.message = String(message);
            await parser.receive(state.step, state.vars);
        }
    } catch (err) {
        events.push({ kind: 'error', text: err.message });
    }
    const { id, community_id, bot_phone, phone, signal_timestamp, message: _m, ...shown } = state.vars;
    return { events, step: state.step, vars: shown };
}

module.exports = { validate, simulate, parse_yaml, to_yaml, removed_steps_in_use };
