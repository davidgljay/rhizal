// Brings an existing database up to date: runs the SQL migrations, then reloads Hasura's
// metadata (tables, relationships and role permissions). Run on every deploy.
const { run_migrations } = require('./initialization/migrate');
const { upload_metadata } = require('./initialization/db_init');

const ATTEMPTS = 12;
const DELAY_MS = 5000;

async function with_retries(label, fn) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (attempt >= ATTEMPTS) {
                throw err;
            }
            console.log(`${label} not ready (${err.message}); retrying in ${DELAY_MS / 1000}s`);
            await new Promise(r => setTimeout(r, DELAY_MS));
        }
    }
}

async function main() {
    await with_retries('Postgres', () => run_migrations());
    await with_retries('Hasura', () => upload_metadata());
    console.log('Database and Hasura metadata are up to date');
}

main().catch(err => {
    console.error('Migration failed:', err.message || err);
    process.exit(1);
});
