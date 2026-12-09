const WebSocket = require('ws');
const fetch = require('node-fetch');
const sqlite = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 60000;
const HEARTBEAT_INTERVAL_MS = 30000;

class WebSocketManager {
    constructor() {
        this.websockets = {};
        this.connections = {};
    }

    connect(on_receive, account_phone) {
        // Each account keeps one connection record that survives reconnects.
        const existing = this.connections[account_phone];
        if (existing) {
            this._clear_timers(existing);
        }
        this.connections[account_phone] = {
            on_receive,
            attempts: 0,
            connected: false,
            stopped: false,
            last_connected_at: null,
            last_message_at: null,
            reconnect_timer: null,
            heartbeat_timer: null,
            awaiting_pong: false,
        };
        this._open(account_phone);
    }

    _open(account_phone) {
        const conn = this.connections[account_phone];
        if (!conn || conn.stopped) return;

        console.log('Connecting to WebSocket for ' + account_phone + '... ');

        const ws = new WebSocket('ws://signal-cli:8080/v1/receive/' + account_phone);
        this.websockets[account_phone] = ws;

        ws.on('open', () => {
            console.log('WebSocket connection established for ' + account_phone);
            conn.connected = true;
            conn.attempts = 0;
            conn.last_connected_at = new Date();
            this._start_heartbeat(account_phone, ws);
        });

        ws.on('pong', () => {
            conn.awaiting_pong = false;
        });

        ws.on('close', (code) => {
            console.log('WebSocket connection closed for ' + account_phone + (code ? ' (code ' + code + ')' : ''));
            // Ignore close events from a socket that has already been replaced.
            if (this.websockets[account_phone] !== ws) return;
            conn.connected = false;
            this._clear_timers(conn);
            this._schedule_reconnect(account_phone);
        });

        ws.on('error', (err) => {
            // 'close' always follows 'error', so reconnect is handled there.
            console.error('WebSocket error:', err);
        });

        ws.on('message', (data) => {
            conn.last_message_at = new Date();
            let parsed;
            try {
                parsed = JSON.parse(data);
            } catch (e) {
                console.error('Error parsing WebSocket message:', e);
                console.error('WebSocket message:', data);
                return;
            }
            try {
                const result = conn.on_receive(parsed);
                // An async handler that rejects must not crash the process.
                if (result && typeof result.catch === 'function') {
                    result.catch(err => console.error('Error handling WebSocket message:', err));
                }
            } catch (err) {
                console.error('Error handling WebSocket message:', err);
            }
        });
    }

    _start_heartbeat(account_phone, ws) {
        const conn = this.connections[account_phone];
        if (conn.heartbeat_timer) clearInterval(conn.heartbeat_timer);
        conn.awaiting_pong = false;
        conn.heartbeat_timer = setInterval(() => {
            if (conn.awaiting_pong) {
                // No pong since the last ping: the connection is dead but never closed.
                console.error('WebSocket heartbeat timed out for ' + account_phone + ', reconnecting');
                ws.terminate();
                return;
            }
            conn.awaiting_pong = true;
            try {
                ws.ping();
            } catch (e) {
                console.error('WebSocket ping failed for ' + account_phone + ':', e);
                ws.terminate();
            }
        }, HEARTBEAT_INTERVAL_MS);
    }

    _schedule_reconnect(account_phone) {
        const conn = this.connections[account_phone];
        if (!conn || conn.stopped || conn.reconnect_timer) return;
        const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** conn.attempts, RECONNECT_MAX_DELAY_MS);
        conn.attempts += 1;
        console.log('Reconnecting WebSocket for ' + account_phone + ' in ' + delay + 'ms (attempt ' + conn.attempts + ')');
        conn.reconnect_timer = setTimeout(() => {
            conn.reconnect_timer = null;
            this._open(account_phone);
        }, delay);
    }

    _clear_timers(conn) {
        if (conn.heartbeat_timer) clearInterval(conn.heartbeat_timer);
        if (conn.reconnect_timer) clearTimeout(conn.reconnect_timer);
        conn.heartbeat_timer = null;
        conn.reconnect_timer = null;
    }

    disconnect(account_phone) {
        const conn = this.connections[account_phone];
        if (conn) {
            conn.stopped = true;
            conn.connected = false;
            this._clear_timers(conn);
        }
        const ws = this.websockets[account_phone];
        if (ws) ws.close();
    }

    disconnect_all() {
        Object.keys(this.connections).forEach(phone => this.disconnect(phone));
    }

    status() {
        const accounts = {};
        let healthy = Object.keys(this.connections).length > 0;
        for (const [phone, conn] of Object.entries(this.connections)) {
            accounts[phone] = {
                connected: conn.connected,
                reconnect_attempts: conn.attempts,
                last_connected_at: conn.last_connected_at,
                last_message_at: conn.last_message_at,
            };
            if (!conn.connected) healthy = false;
        }
        return { healthy, accounts };
    }

    async send(recipients, from_number, message) {
        if (!Array.isArray(recipients)) {
            console.error('Recipients must be an array');
            return;
        }
        const send_endpoint = `http://signal-cli:8080/v2/send/`;
        const body = {
            recipients,
            number: from_number,
            message
        };
        return await fetch(send_endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
        })
        .then(async response => {
            if (!response.ok) {
                console.error('Error sending message:', response.statusText);
            }
            this.clear_local_storage();
            const data = await response.json().catch(() => ({}));
            if (data.error) {
                console.error('Error in response:', data.error);
            }
            return data;
        })
        .catch(error => {
            console.error('Error sending message:', error);
        });
    }

    async leave_group(group_id, bot_number) {
        const leave_endpoint = `http://signal-cli:8080/v1/groups/${bot_number}/${group_id}/quit`;
        return await fetch(leave_endpoint, { method: 'POST' })
            .then(response => {
                if (!response.ok) {
                    console.error('Error leaving group:', response.statusText);
                    console.error('Response status:', response.status);
                }
            })
            .catch(error => {
                console.error('Error leaving group:', error);
            });
    }

    async show_typing_indicator(to_phone, from_phone) {
        const typing_endpoint = `http://signal-cli:8080/v1/typing-indicator/${from_phone}`;
        const body = {
            recipient: to_phone
        };
        await fetch(typing_endpoint, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
        })
            .then(response => {
                if (!response.ok) {
                    console.error('Error sending typing indicator:', response.statusText);
                }
            })
            .catch(error => {
                console.error('Error sending typing indicator:', error);
            });
    }

    async emoji_reaction(to_phone, from_phone, message_timestamp, emoji, group_id) {
        const reaction_endpoint = `http://signal-cli:8080/v1/reactions/${from_phone}`;
        const body = {
            reaction: emoji,
            recipient: group_id ? 'group.' + group_id : to_phone,
            target_author: to_phone,
            timestamp: message_timestamp
        };
        await fetch(reaction_endpoint, {
            method: 'POST',
            headers: {
            'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
        })
            .then(response => {
            if (!response.ok) {
                console.error('Error sending emoji reaction:', response.statusText);
            }
            })
            .catch(error => {
            console.error('Error sending emoji reaction:', error);
            });
    }

    // signal-cli keeps the plaintext of every sent message in message_send_log_content so it can
    // resend when a recipient fails to decrypt. Rhizal clears that table after each send so message
    // content is not kept at rest. signal-cli-rest-api has no way to pass signal-cli's
    // --disable-send-log flag, so we write to signal-cli's database directly. Keep the connection
    // short-lived and wait on signal-cli's lock rather than failing.
    // Set RHIZAL_CLEAR_SIGNAL_SEND_LOG=false to turn this off.
    clear_local_storage() {
        if (process.env.RHIZAL_CLEAR_SIGNAL_SEND_LOG === 'false') {
            return;
        }
        const baseDir = '/home/.local/share/signal-cli/data';
        let directories;
        try {
            directories = fs.readdirSync(baseDir, { withFileTypes: true })
                .filter(dirent => dirent.isDirectory() && dirent.name.endsWith('.d'))
                .map(dirent => path.join(baseDir, dirent.name));
        } catch (error) {
            console.error(`Could not read signal-cli data directory ${baseDir}:`, error.message);
            return;
        }

        for (const dir of directories) {
            const dbPath = path.join(dir, 'account.db');
            if (!fs.existsSync(dbPath)) {
                continue;
            }
            let signal_db;
            try {
                signal_db = sqlite(dbPath, { fileMustExist: true, timeout: 5000 });
                signal_db.prepare('DELETE FROM message_send_log_content;').run();
            } catch (error) {
                console.error(`Failed to clear signal-cli send log in ${dbPath}:`, error.message);
            } finally {
                if (signal_db) {
                    try {
                        signal_db.close();
                    } catch (error) {
                        console.error(`Failed to close ${dbPath}:`, error.message);
                    }
                }
            }
        }
    }

    async get_group_info(bot_phone, group_id) {
        const get_group_info_endpoint = `http://signal-cli:8080/v1/groups/${bot_phone}/group.${group_id}`;
        return await fetch(get_group_info_endpoint, { method: 'GET' })
            .then(response => {
                if (!response.ok) {
                    console.error('Error getting group info:', response.statusText);
                    console.error('Response status:', response.status);
                    return new Error('Error getting group info:', response.statusText);
                }
                return response.json();
            })
    }

    async get_contacts(bot_phone) {
        const get_contacts_endpoint = `http://signal-cli:8080/v1/contacts/${bot_phone}`;
        return await fetch(get_contacts_endpoint, { method: 'GET' })
            .then(async response => {
                if (!response.ok) {
                    console.error('Error getting member info:', response.statusText);
                }
                const response_data = await response.json();
                const contacts = response_data.reduce((hashmap, contact) => {
                    hashmap[contact.number] = contact.uuid;
                    return hashmap;
                }, {});
                return contacts;
            })
    }
}

const webSocketManager = new WebSocketManager();
module.exports = webSocketManager;