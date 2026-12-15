jest.mock('../../apis/graphql');
const { graphql } = require('../../apis/graphql');
const Message = require('../../models/message');
const Announcement = require('../../models/announcement');

describe('announcement audiences', () => {
    it('always leaves out members who opted out', () => {
        const f = Announcement.audience_filter('c1', { kind: 'everyone' });
        expect(f._and).toEqual([{ community_id: { _eq: 'c1' } }, { opted_out_announcements: { _eq: false } }]);
    });
    it('filters by onboarding, role and join date', () => {
        expect(Announcement.audience_filter('c1', { kind: 'onboarded' })._and[2]).toEqual({ step: { _eq: 'done' } });
        expect(Announcement.audience_filter('c1', { kind: 'permission', permission: 'onboarding' })._and[2]).toEqual({ permissions: { _contains: ['onboarding'] } });
        expect(Announcement.audience_filter('c1', { kind: 'joined_since', since: '2026-12-01' })._and[2]).toEqual({ created_at: { _gte: '2026-12-01T00:00:00.000Z' } });
        expect(() => Announcement.audience_filter('c1', { kind: 'nope' })).toThrow();
        expect(() => Announcement.audience_filter('c1', { kind: 'joined_since', since: 'x' })).toThrow();
    });
    it('fills in names', () => {
        expect(Announcement.personalize('Hi {{informal_name}} / {{name}}', { name: 'Marisol', informal_name: 'Mari' })).toBe('Hi Mari / Marisol');
        expect(Announcement.personalize('Hi {{informal_name}}', { name: 'Theo' })).toBe('Hi Theo');
    });
});

describe('sending an announcement', () => {
    let status;
    let sets;
    beforeEach(() => {
        jest.resetAllMocks();
        status = 'sending';
        sets = [];
        graphql.mockImplementation(async (query, vars) => {
            if (query.includes('GetAnnouncement')) return { data: { announcements_by_pk: { id: 'a1', text: 'Hi {{name}}', status: 'queued', audience: { kind: 'everyone' }, community: { id: 'c1', bot_phone: '+1' } } } };
            if (query.includes('ClaimAnnouncement')) return { data: { update_announcements: { affected_rows: 1 } } };
            if (query.includes('AnnouncementRecipients')) return { data: { memberships: Array.from({ length: 25 }, (_, i) => ({ id: 'm' + i, name: 'P' + i, user: { phone: 'u' + i } })) } };
            if (query.includes('AnnouncementStatus')) return { data: { announcements_by_pk: { status } } };
            if (query.includes('AnnouncementProgress')) { sets.push(vars.set); return { data: {} }; }
            return { data: {} };
        });
    });

    it('sends to every recipient and records the result', async () => {
        const send = jest.spyOn(Message, 'send_tracked').mockImplementation(async (c, id) => id !== 'm3');
        const r = await Announcement.run('a1', { delay: 0 });
        expect(r).toEqual({ sent: 24, failed: 1, stopped: false, total: 25 });
        expect(send).toHaveBeenCalledWith('c1', 'm0', 'u0', '+1', 'Hi P0', 'announcement', 0);
        expect(sets[0]).toEqual({ total: 25 });
        expect(sets[sets.length - 1]).toEqual(expect.objectContaining({ status: 'sent', sent_count: 24, failed_count: 1 }));
        send.mockRestore();
    });

    it('stops part way when asked', async () => {
        const send = jest.spyOn(Message, 'send_tracked').mockImplementation(async () => { status = 'stopping'; return true; });
        const r = await Announcement.run('a1', { delay: 0 });
        expect(r.stopped).toBe(true);
        expect(r.sent).toBe(10);
        expect(sets[sets.length - 1].status).toBe('stopped');
        send.mockRestore();
    });

    it('does nothing if another caller already claimed it', async () => {
        graphql.mockImplementation(async (query) => {
            if (query.includes('GetAnnouncement')) return { data: { announcements_by_pk: { id: 'a1', status: 'queued', community: {} } } };
            if (query.includes('ClaimAnnouncement')) return { data: { update_announcements: { affected_rows: 0 } } };
            return { data: {} };
        });
        const send = jest.spyOn(Message, 'send_tracked');
        expect(await Announcement.run('a1')).toEqual({ skipped: true });
        expect(send).not.toHaveBeenCalled();
        send.mockRestore();
    });

    it('queues scheduled announcements that are due', async () => {
        graphql.mockImplementation(async (query) => {
            if (query.includes('QueueDueAnnouncements')) return { data: { update_announcements: { returning: [] } } };
            return { data: {} };
        });
        expect(await Announcement.start_due(new Date('2026-12-15T00:00:00Z'))).toEqual([]);
        expect(graphql.mock.calls[0][1]).toEqual({ now: '2026-12-15T00:00:00.000Z' });
    });
});
