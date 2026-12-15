const webSocketManager = require('./apis/signal');
const { receive_raw_message } = require('./routes/ws');
const { group_join_or_leave } = require('./handlers/receive_message');
const Community = require('./models/community');
const { start_health_server } = require('./health');
const Announcement = require('./models/announcement');

const ANNOUNCEMENT_POLL_MS = 60 * 1000;
let announcement_timer = null;

const STARTUP_RETRY_DELAY_MS = 5000;
// Permissions are re-checked on every group join/leave event, and also on this timer so a
// missed event or a failed check can't leave someone with permissions they've lost.
const PERMISSION_AUDIT_INTERVAL_MS = parseInt(process.env.PERMISSION_AUDIT_INTERVAL_MS || '', 10) || 15 * 60 * 1000;
const audit_timers = [];

const health_server = start_health_server(webSocketManager);

// Hasura may not be ready when the bot starts, so keep retrying instead of crashing.
async function start() {
    try {
        const bot_phones = await Community.get_bot_phones();
        // An announcement that was sending when the bot last stopped can't be resumed safely.
        const interrupted = await Announcement.mark_interrupted();
        if (interrupted > 0) {
            console.log(`Marked ${interrupted} announcement(s) as interrupted`);
        }
        if (!announcement_timer) {
            announcement_timer = setInterval(() => {
                Announcement.start_due().catch(err => console.error('Scheduled announcement check failed:', err.message || err));
            }, ANNOUNCEMENT_POLL_MS);
        }
        bot_phones.forEach(bot_phone => {
            webSocketManager.connect(receive_raw_message, bot_phone);
            audit_timers.push(setInterval(() => {
                group_join_or_leave(bot_phone).catch(err => console.error('Scheduled permission audit failed:', err.message || err));
            }, PERMISSION_AUDIT_INTERVAL_MS));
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
    audit_timers.forEach(clearInterval);
    if (announcement_timer) clearInterval(announcement_timer);
    webSocketManager.disconnect_all();
    health_server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start();
