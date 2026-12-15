const tools = require('../../panel/script_tools');

describe('script validation', () => {
    const ok = {
        0: { send: ['Hi {{name}}'], on_receive: [{ set_variable: { variable: 'zip', value: 'regex(message, /\\d{5}/)' } }, { step: 1 }] },
        1: { send: ['Got {{zip}}'], on_receive: { if: 'regex(message, /yes/)', then: [{ step: 'done' }], else: [{ step: 0 }] } },
    };

    it('accepts a working script', () => {
        const r = tools.validate(ok);
        expect(r.errors).toEqual([]);
        expect(r.warnings).toEqual([]);
        expect(r.steps.map(s => s.step)).toEqual(['0', '1']);
        expect(r.steps[1].goes_to).toEqual(['done', '0']);
    });

    it('reports a missing step 0, unknown targets, bad patterns and unknown actions', () => {
        const r = tools.validate({
            1: { send: ['x'], on_receive: [{ step: 5 }, { sned: true }, { if: 'regex(message, /(/)', then: [{ step: 1 }] }] },
            2: { send: 'not a list', on_receive: { if: 'x', then: { step: 1 } } },
        });
        const text = r.errors.join('\n');
        expect(text).toMatch(/no step 0/);
        expect(text).toMatch(/goes to step 5/);
        expect(text).toMatch(/"sned" is not an action/);
        expect(text).toMatch(/not a valid regular expression/);
        expect(text).toMatch(/"send" must be a list/);
        expect(text).toMatch(/"then" must be a list/);
    });

    it('rejects regex flags the parser cannot read', () => {
        const r = tools.validate({ 0: { send: [], on_receive: { if: 'regex(message, /yes/i)', then: [{ step: 'done' }] } } });
        expect(r.errors.join(' ')).toMatch(/flags/);
    });

    it('warns about variables nobody sets', () => {
        const r = tools.validate({ 0: { send: ['Hi {{nickname}}'], on_receive: [{ step: 'done' }] } });
        expect(r.warnings.join(' ')).toMatch(/nickname/);
    });

    it('finds removed steps that members are on', () => {
        expect(tools.removed_steps_in_use({ 0: {}, 1: {} }, { 0: 2, 2: 4, done: 9, 3: 0 })).toEqual([{ step: '2', count: 4 }]);
    });

    it('parses YAML and reports errors with a line number', () => {
        expect(tools.parse_yaml('0:\n  send: [a]\n').script).toEqual({ 0: { send: ['a'] } });
        expect(tools.parse_yaml('0: [\n').error).toMatch(/doesn't parse/);
        expect(tools.parse_yaml('- a\n').error).toMatch(/list of steps/);
    });
});

describe('dry-run chat', () => {
    const script = {
        0: { send: ['Name?'], on_receive: [{ set_variable: { variable: 'name', value: 'message' } }, { send_to_onboarding: { preamble: 'New:' } }, { step: 1 }] },
        1: { send: ['Thanks {{name}}'], on_receive: [{ step: 'done' }] },
    };

    it('shows what the bot sends at a step', async () => {
        const r = await tools.simulate(script, '0', null);
        expect(r.events).toEqual([{ kind: 'bot', text: 'Name?' }]);
        expect(r.step).toBe('0');
    });

    it('runs a reply through the logic without sending anything', async () => {
        const r = await tools.simulate(script, '0', 'Dana');
        expect(r.events.map(e => e.text)).toEqual(['Saves name = Dana', 'Relays to onboarding group: New:\n\nDana', 'Thanks Dana']);
        expect(r.step).toBe('1');
        expect(r.vars).toEqual({ name: 'Dana' });
    });

    it('turns parser errors into an event', async () => {
        const r = await tools.simulate(script, '7', 'x');
        expect(r.events[0]).toEqual({ kind: 'error', text: 'Step missing from script' });
    });
});
