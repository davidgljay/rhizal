// Rhizal admin panel: a small web server for organizers. It serves the panel's static
// page and a JSON API. It holds no Hasura admin secret and no Signal keys; see clients.js.
const http = require('http');
const fs = require('fs');
const path = require('path');
const auth = require('./auth');
const api = require('./api');

const COOKIE = 'rhizal_panel';
const MAX_BODY = 256 * 1024;
const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/app.css': ['app.css', 'text/css; charset=utf-8'],
    '/vendor/js-yaml.js': [path.join(path.dirname(require.resolve('js-yaml')), 'dist', 'js-yaml.min.js'), 'text/javascript; charset=utf-8'],
};

const SECURITY_HEADERS = {
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
};

function secure_cookies() {
    return (process.env.PANEL_URL || '').startsWith('https://');
}

function send(res, status, body, headers = {}) {
    const json = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(json);
}

function parse_cookies(header = '') {
    const out = {};
    for (const part of header.split(';')) {
        const i = part.indexOf('=');
        if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
}

function session_cookie(token, max_age) {
    return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${max_age}${secure_cookies() ? '; Secure' : ''}`;
}

function read_body(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', c => {
            size += c.length;
            if (size > MAX_BODY) { reject(new api.ApiError(413, 'Request too large')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            if (!chunks.length) return resolve({});
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
            catch (e) { reject(new api.ApiError(400, 'Invalid JSON')); }
        });
        req.on('error', reject);
    });
}

function client_ip(req) {
    // Behind the bundled reverse proxy; trust only its X-Forwarded-For.
    const xff = req.headers['x-forwarded-for'];
    if (process.env.PANEL_TRUST_PROXY !== 'false' && typeof xff === 'string' && xff) {
        return xff.split(',').pop().trim();
    }
    return req.socket.remoteAddress || 'unknown';
}

function serve_static(req, res, pathname) {
    const entry = STATIC[pathname];
    if (!entry) return false;
    const file = path.isAbsolute(entry[0]) ? entry[0] : path.join(PUBLIC_DIR, entry[0]);
    fs.readFile(file, (err, data) => {
        if (err) { send(res, 404, { error: 'not found' }); return; }
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': entry[1], 'Cache-Control': 'no-cache' });
        res.end(data);
    });
    return true;
}

async function handle(req, res) {
    const url = new URL(req.url, 'http://panel.local');
    const pathname = url.pathname;
    if (req.method === 'GET' && pathname === '/healthz') {
        return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && serve_static(req, res, pathname)) {
        return;
    }
    if (!pathname.startsWith('/api/')) {
        return send(res, 404, { error: 'not found' });
    }
    // Every state-changing call must come from the panel's own script: a JSON body plus a
    // custom header, which a cross-site form can't send. SameSite=Strict cookies add to that.
    if (req.method !== 'GET') {
        if (req.headers['x-rhizal-panel'] !== '1' || !String(req.headers['content-type'] || '').startsWith('application/json')) {
            return send(res, 403, { error: 'Refused: missing panel header' });
        }
    }
    try {
        if (req.method === 'POST' && pathname === '/api/login') {
            const body = await read_body(req);
            const { token } = await auth.login(body.code, { ip: client_ip(req), user_agent: req.headers['user-agent'] || '' });
            return send(res, 200, { ok: true }, { 'Set-Cookie': session_cookie(token, auth.SESSION_HOURS * 3600) });
        }
        const token = parse_cookies(req.headers.cookie)[COOKIE];
        const found = await auth.check_session(token);
        if (!found) {
            return send(res, 401, { error: 'Signed out' }, token ? { 'Set-Cookie': session_cookie('', 0) } : {});
        }
        const route = api.match(req.method, pathname);
        if (!route) return send(res, 404, { error: 'not found' });
        const body = req.method === 'GET' ? {} : await read_body(req);
        const query = Object.fromEntries(url.searchParams.entries());
        const result = await route.handler(found, { params: route.params, query, body });
        const headers = pathname === '/api/logout' ? { 'Set-Cookie': session_cookie('', 0) } : {};
        return send(res, 200, result === undefined ? {} : result, headers);
    } catch (err) {
        const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
        if (status >= 500) console.error('Panel error:', err.message || err);
        return send(res, status, { error: status >= 500 && !err.status ? 'Something went wrong. Try again.' : err.message });
    }
}

function start(port = process.env.PANEL_PORT || 4000) {
    for (const name of ['PANEL_JWT_KEY', 'PANEL_INTERNAL_TOKEN']) {
        if (!process.env[name] || process.env[name].length < 32) {
            throw new Error(`${name} must be set to at least 32 characters`);
        }
    }
    const server = http.createServer((req, res) => {
        handle(req, res).catch(err => {
            console.error('Panel error:', err);
            if (!res.headersSent) send(res, 500, { error: 'Something went wrong.' });
        });
    });
    server.listen(port, () => console.log('Rhizal admin panel listening on port ' + server.address().port));
    return server;
}

if (require.main === module) {
    const server = start();
    const stop = () => server.close(() => process.exit(0));
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
}

module.exports = { handle, start, parse_cookies, session_cookie, client_ip };
