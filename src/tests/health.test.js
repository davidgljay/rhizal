const http = require('http');
const { start_health_server } = require('../health');

function get(port, path) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path }, res => {
            let body = '';
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
        }).on('error', reject);
    });
}

describe('health server', () => {
    let server;
    let status;
    const manager = { status: () => status };

    beforeAll(done => {
        jest.spyOn(console, 'log').mockImplementation();
        server = start_health_server(manager, 0);
        server.on('listening', done);
    });

    afterAll(done => { server.close(done); });

    it('returns 200 when all connections are healthy', async () => {
        status = { healthy: true, accounts: { '+1555': { connected: true } } };
        const res = await get(server.address().port, '/health');
        expect(res.status).toBe(200);
        expect(res.body).toEqual(status);
    });

    it('returns 503 when a connection is down', async () => {
        status = { healthy: false, accounts: { '+1555': { connected: false } } };
        const res = await get(server.address().port, '/health');
        expect(res.status).toBe(503);
        expect(res.body.healthy).toBe(false);
    });

    it('returns 404 for other paths', async () => {
        const res = await get(server.address().port, '/other');
        expect(res.status).toBe(404);
    });
});
