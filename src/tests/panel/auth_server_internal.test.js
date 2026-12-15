jest.mock('../../panel/clients');
jest.mock('../../apis/graphql');
jest.mock('../../models/message');
const { gql, bot } = require('../../panel/clients');
const { graphql } = require('../../apis/graphql');
const Message = require('../../models/message');
const auth = require('../../panel/auth');
const server = require('../../panel/server');
const internal = require('../../routes/internal_api');

const NOW = new Date('2026-12-15T20:00:00Z');

describe('panel sign-in', () => {
    beforeEach(() => { jest.resetAllMocks(); auth.reset_failures(); bot.mockResolvedValue({}); process.env.PANEL_INTERNAL_TOKEN = 'x'.repeat(40); });

    it('locks an address out after five wrong codes', async () => {
        gql.mockResolvedValue({ panel_login_codes: [] });
        for (let i = 0; i < 5; i++) {
            await expect(auth.login('123456', { ip: '1.1.1.1', now: NOW })).rejects.toMatchObject({ status: 401 });
        }
        await expect(auth.login('123456', { ip: '1.1.1.1', now: NOW })).rejects.toMatchObject({ status: 429 });
        await expect(auth.login('123456', { ip: '2.2.2.2', now: NOW })).rejects.toMatchObject({ status: 401 });
        expect(auth.locked_out('1.1.1.1', NOW.getTime() + 16 * 60 * 1000)).toBe(false);
    });

    it('refuses a member who lost their panel role', async () => {
        gql.mockImplementation(async (query) => {
            if (query.includes('FindCode')) return { panel_login_codes: [{ id: 'c', membership_id: 'm1', community_id: 'c1' }] };
            if (query.includes('UseCode')) return { update_panel_login_codes: { affected_rows: 1 } };
            return { memberships_by_pk: { id: 'm1', community_id: 'c1', permissions: ['group_comms'] } };
        });
        await expect(auth.login('123 456', { ip: '3.3.3.3', now: NOW })).rejects.toMatchObject({ status: 403 });
    });

    it('signs in with a good code and sends a notice over Signal', async () => {
        gql.mockImplementation(async (query) => {
            if (query.includes('FindCode')) return { panel_login_codes: [{ id: 'c', membership_id: 'm1', community_id: 'c1' }] };
            if (query.includes('UseCode')) return { update_panel_login_codes: { affected_rows: 1 } };
            if (query.includes('AuthMember')) return { memberships_by_pk: { id: 'm1', name: 'Dana', community_id: 'c1', permissions: ['announcement'] } };
            return {};
        });
        const { token } = await auth.login('123456', { ip: '4.4.4.4', user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Firefox/130.0', now: NOW });
        expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
        expect(bot.mock.calls[0][1].text).toContain('Firefox on macOS');
    });

    it('ends idle sessions and sessions whose member lost access', async () => {
        const session = (extra) => ({ panel_sessions: [{ id: 's', expires_at: '2026-12-16T00:00:00Z', last_seen_at: '2026-12-15T19:59:30Z', membership: { permissions: ['announcement'] }, ...extra }] });
        gql.mockResolvedValueOnce(session({ last_seen_at: '2026-12-15T19:00:00Z' })).mockResolvedValue({});
        expect(await auth.check_session('tok', NOW)).toBeNull();
        gql.mockReset();
        gql.mockResolvedValueOnce(session({ membership: { permissions: [] } })).mockResolvedValue({});
        expect(await auth.check_session('tok', NOW)).toBeNull();
        gql.mockReset();
        gql.mockResolvedValueOnce(session({})).mockResolvedValue({});
        expect(await auth.check_session('tok', NOW)).not.toBeNull();
    });
});

function fake(method, url, headers = {}) {
    const res = { status: 0, headers: {}, body: '' };
    res.writeHead = (s, h) => { res.status = s; Object.assign(res.headers, h); };
    res.setHeader = (k, v) => { res.headers[k] = v; };
    res.end = (b) => { res.body = b || ''; };
    const req = { method, url, headers, socket: { remoteAddress: '127.0.0.1' }, on: () => req };
    return { req, res };
}

describe('panel server', () => {
    beforeEach(() => jest.resetAllMocks());

    it('refuses state changes without the panel header', async () => {
        const { req, res } = fake('POST', '/api/login', { 'content-type': 'application/x-www-form-urlencoded' });
        await server.handle(req, res);
        expect(res.status).toBe(403);
    });

    it('answers 401 when there is no session', async () => {
        gql.mockResolvedValue({ panel_sessions: [] });
        const { req, res } = fake('GET', '/api/me');
        await server.handle(req, res);
        expect(res.status).toBe(401);
    });

    it('parses cookies and marks them HttpOnly and SameSite=Strict', () => {
        expect(server.parse_cookies('a=1; rhizal_panel=xyz')).toEqual({ a: '1', rhizal_panel: 'xyz' });
        expect(server.session_cookie('t', 60)).toMatch(/HttpOnly.*SameSite=Strict|SameSite=Strict.*HttpOnly/);
    });
});

describe('internal API', () => {
    beforeEach(() => { jest.resetAllMocks(); process.env.PANEL_INTERNAL_TOKEN = 'x'.repeat(40); });
    afterAll(() => { delete process.env.PANEL_INTERNAL_TOKEN; });

    it('checks the token in constant time and rejects anything else', () => {
        expect(internal.token_ok('Bearer ' + 'x'.repeat(40))).toBe(true);
        expect(internal.token_ok('Bearer ' + 'x'.repeat(39))).toBe(false);
        expect(internal.token_ok('x'.repeat(40))).toBe(false);
        expect(internal.token_ok(undefined)).toBe(false);
    });

    it('will not message a member of another community', async () => {
        graphql.mockResolvedValue({ data: { memberships_by_pk: { id: 'm1', community_id: 'other' } } });
        await expect(internal.routes['/internal/dm']({ community_id: 'c1', membership_id: 'm1', text: 'hi' })).rejects.toMatchObject({ status: 404 });
        expect(Message.send_tracked).not.toHaveBeenCalled();
    });

    it('prefixes direct messages with the sender name', async () => {
        graphql.mockResolvedValue({ data: { memberships_by_pk: { id: 'm1', community_id: 'c1', user: { phone: 'u1' }, community: { id: 'c1', bot_phone: '+1' } } } });
        Message.send_tracked.mockResolvedValue(true);
        await internal.routes['/internal/dm']({ community_id: 'c1', membership_id: 'm1', text: ' See you Tuesday ', from_name: 'Dana' });
        expect(Message.send_tracked.mock.calls[0][4]).toBe('Message from Dana: See you Tuesday');
    });
});
