const crypto = require('crypto');
const secrets = require('../../helpers/panel_secrets');
const { sign_token, CLAIMS } = require('../../panel/clients');

describe('panel secrets', () => {
    beforeEach(() => { process.env.PANEL_INTERNAL_TOKEN = 'a'.repeat(40); process.env.PANEL_JWT_KEY = 'b'.repeat(40); });

    it('hashes codes with the shared key, ignoring spaces', () => {
        expect(secrets.hash_code('123 456')).toBe(secrets.hash_code('123456'));
        const other = secrets.hash_code('123456');
        process.env.PANEL_INTERNAL_TOKEN = 'c'.repeat(40);
        expect(secrets.hash_code('123456')).not.toBe(other);
    });

    it('refuses to hash without a long enough key', () => {
        process.env.PANEL_INTERNAL_TOKEN = 'short';
        expect(() => secrets.hash_code('123456')).toThrow(/PANEL_INTERNAL_TOKEN/);
    });

    it('makes six-digit codes and formats them', () => {
        for (let i = 0; i < 50; i++) expect(secrets.new_code()).toMatch(/^\d{6}$/);
        expect(secrets.format_code('012345')).toBe('012 345');
    });

    it('knows which permissions open the panel', () => {
        expect(secrets.has_panel_access(['group_comms'])).toBe(false);
        expect(secrets.has_panel_access(['group_comms', 'scripts'])).toBe(true);
        expect(secrets.has_panel_access(undefined)).toBe(false);
    });

    it('signs short-lived Hasura tokens for one role and community', () => {
        const token = sign_token({ role: 'panel', community_id: 'c1', membership_id: 'm1' }, 120, 1000000);
        const [h, p, sig] = token.split('.');
        expect(crypto.createHmac('sha256', 'b'.repeat(40)).update(h + '.' + p).digest('base64url')).toBe(sig);
        const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
        expect(payload.exp - payload.iat).toBe(120);
        expect(payload[CLAIMS]).toEqual({ 'x-hasura-allowed-roles': ['panel'], 'x-hasura-default-role': 'panel', 'x-hasura-community-id': 'c1', 'x-hasura-membership-id': 'm1' });
    });

    it('refuses to sign without a long enough key', () => {
        process.env.PANEL_JWT_KEY = 'x';
        expect(() => sign_token({ role: 'panel' })).toThrow(/PANEL_JWT_KEY/);
    });
});
