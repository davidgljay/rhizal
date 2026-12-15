// The panel's two outside connections: Hasura, with a short-lived token for a narrow
// role (never the admin secret), and the bot's internal API for anything that sends.
const crypto = require('crypto');
const fetch = require('node-fetch');

const CLAIMS = 'https://hasura.io/jwt/claims';

function jwt_key() {
    const key = process.env.PANEL_JWT_KEY;
    if (!key || key.length < 32) {
        throw new Error('PANEL_JWT_KEY must be set (at least 32 characters)');
    }
    return key;
}

function b64(value) {
    return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
}

// role "panel_auth" reads sessions and sign-in codes; role "panel" acts for one member
// in one community, and Hasura's row filters keep it there.
function sign_token({ role, community_id, membership_id }, ttl_seconds = 120, now = Date.now()) {
    const iat = Math.floor(now / 1000);
    const claims = { 'x-hasura-allowed-roles': [role], 'x-hasura-default-role': role };
    if (community_id) claims['x-hasura-community-id'] = community_id;
    if (membership_id) claims['x-hasura-membership-id'] = membership_id;
    const header = b64({ alg: 'HS256', typ: 'JWT' });
    const payload = b64({ sub: membership_id || 'rhizal-panel', iat, exp: iat + ttl_seconds, [CLAIMS]: claims });
    const sig = crypto.createHmac('sha256', jwt_key()).update(header + '.' + payload).digest('base64url');
    return header + '.' + payload + '.' + sig;
}

async function gql(query, variables, identity) {
    const url = process.env.PANEL_GRAPHQL_URL || 'http://graphql-engine:8080/v1/graphql';
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sign_token(identity) },
        body: JSON.stringify({ query, variables }),
    });
    const data = await response.json();
    if (!response.ok || data.errors) {
        throw new Error(data.errors ? data.errors[0].message : `Hasura returned ${response.status}`);
    }
    return data.data;
}

async function bot(path, body) {
    const base = process.env.PANEL_BOT_URL || 'http://rhizal:3000';
    const response = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.PANEL_INTERNAL_TOKEN },
        body: JSON.stringify(body),
    });
    let data = {};
    try { data = await response.json(); } catch (err) { /* empty body */ }
    if (!response.ok) {
        const err = new Error(data.error || `The bot returned ${response.status}`);
        err.status = response.status >= 500 ? 502 : response.status;
        throw err;
    }
    return data;
}

module.exports = { sign_token, gql, bot, CLAIMS };
