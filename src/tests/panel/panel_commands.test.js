jest.mock('../../apis/graphql');
jest.mock('../../models/message');
const { graphql } = require('../../apis/graphql');
const Message = require('../../models/message');
const { handle_login, handle_logout, handle_opt_out } = require('../../handlers/panel_commands');
const { hash_code } = require('../../helpers/panel_secrets');

const member = (permissions = ['announcement']) => ({ id: 'm1', name: 'Dana', permissions, user: { phone: 'uuid-1' }, community: { id: 'c1', bot_phone: '+1555' } });

describe('#login', () => {
    beforeEach(() => {
        jest.resetAllMocks();
        process.env.PANEL_URL = 'https://panel.example.org';
        process.env.PANEL_INTERNAL_TOKEN = 't'.repeat(40);
    });
    afterAll(() => { delete process.env.PANEL_URL; delete process.env.PANEL_INTERNAL_TOKEN; });

    it('does nothing when the panel is off', async () => {
        delete process.env.PANEL_URL;
        expect(await handle_login(member())).toBe(false);
        expect(graphql).not.toHaveBeenCalled();
    });

    it('refuses members without a panel permission', async () => {
        expect(await handle_login(member(['group_comms']))).toBe(true);
        expect(graphql).not.toHaveBeenCalled();
        expect(Message.send.mock.calls[0][4]).toMatch(/Only members with/);
    });

    it('stores only a hash of the code and sends the code by direct message', async () => {
        graphql.mockImplementation(async (query) => {
            if (query.includes('RecentLoginCodes')) return { data: { recent: { aggregate: { count: 0 } }, clash: [] } };
            return { data: {} };
        });
        expect(await handle_login(member(), new Date('2026-12-15T20:00:00Z'))).toBe(true);
        const insert = graphql.mock.calls.find(c => c[0].includes('InsertLoginCode'))[1];
        const text = Message.send.mock.calls[0][4];
        const code = text.match(/(\d{3}) (\d{3})/);
        expect(insert.code_hash).toBe(hash_code(code[1] + code[2]));
        expect(insert.expires_at).toBe('2026-12-15T20:10:00.000Z');
        expect(JSON.stringify(insert)).not.toContain(code[1] + code[2]);
        expect(Message.send.mock.calls[0][2]).toBe('uuid-1');
        expect(text).toContain('https://panel.example.org');
    });

    it('limits codes to three an hour', async () => {
        graphql.mockImplementation(async (query) => {
            if (query.includes('RecentLoginCodes')) return { data: { recent: { aggregate: { count: 3 } }, clash: [] } };
            return { data: {} };
        });
        await handle_login(member());
        expect(graphql.mock.calls.some(c => c[0].includes('InsertLoginCode'))).toBe(false);
        expect(Message.send.mock.calls[0][4]).toMatch(/last hour/);
    });

    it('#logout ends every session and unused code', async () => {
        graphql.mockResolvedValue({ data: { update_panel_sessions: { affected_rows: 2 }, delete_panel_login_codes: { affected_rows: 0 } } });
        expect(await handle_logout(member())).toBe(true);
        expect(Message.send.mock.calls[0][4]).toBe('Signed out of 2 admin panel sessions.');
    });
});

describe('STOP and START', () => {
    beforeEach(() => { jest.resetAllMocks(); graphql.mockResolvedValue({ data: {} }); });

    it.each([['STOP', true], [' stop! ', true], ['Unsubscribe', true], ['start', false]])('%s sets opt-out to %s', async (text, value) => {
        expect(await handle_opt_out(member([]), text)).toBe(true);
        expect(graphql.mock.calls[0][1]).toEqual({ id: 'm1', value });
    });

    it('ignores other messages', async () => {
        expect(await handle_opt_out(member([]), 'please stop by the meeting')).toBe(false);
        expect(graphql).not.toHaveBeenCalled();
    });
});
