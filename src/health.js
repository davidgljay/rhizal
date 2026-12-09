const http = require('http');

// Minimal HTTP health endpoint. GET /health returns 200 when every Signal
// WebSocket is connected and 503 otherwise, with per-account details as JSON.
function start_health_server(webSocketManager, port = process.env.HEALTH_PORT || 3000) {
    const server = http.createServer((req, res) => {
        if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
            const status = webSocketManager.status();
            res.writeHead(status.healthy ? 200 : 503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(status));
            return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
    });
    server.listen(port, () => {
        console.log('Health check listening on port ' + server.address().port);
    });
    return server;
}

module.exports = { start_health_server };
