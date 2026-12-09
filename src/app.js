const webSocketManager = require('./apis/signal');
const { receive_raw_message } = require('./routes/ws');
const Community = require('./models/community');
const { start_health_server } = require('./health');

const STARTUP_RETRY_DELAY_MS = 5000;

const health_server = start_health_server(webSocketManager);

// Hasura may not be ready when the bot starts, so keep retrying instead of crashing.
async function start() {
    try {
        const bot_phones = await Community.get_bot_phones();
        bot_phones.forEach(bot_phone => {
            webSocketManager.connect(receive_raw_message, bot_phone);
        });
    } catch (err) {
        console.error('Could not load bot phone numbers, retrying in ' + STARTUP_RETRY_DELAY_MS + 'ms:', err.message || err);
        setTimeout(start, STARTUP_RETRY_DELAY_MS);
    }
}

process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason);
});

function shutdown(signal) {
    console.log('Received ' + signal + ', shutting down');
    webSocketManager.disconnect_all();
    health_server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start();
