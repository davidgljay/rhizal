const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

function pg_client() {
    return new Client({
        host: process.env.PGHOST || 'postgres',
        port: process.env.PGPORT ? parseInt(process.env.PGPORT) : 5432,
        user: process.env.PGUSER || 'postgres',
        password: process.env.POSTGRES_PASSWORD || 'postgres',
        database: process.env.PGDATABASE || 'postgres',
    });
}

function migration_files(dir = MIGRATIONS_DIR) {
    return fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
}

// Every migration is written to be safe to run again, so all of them run every time,
// in name order, each in its own transaction.
async function run_migrations({ client = pg_client(), dir = MIGRATIONS_DIR, log = console.log } = {}) {
    await client.connect();
    try {
        for (const file of migration_files(dir)) {
            const sql = fs.readFileSync(path.join(dir, file), 'utf8');
            await client.query('BEGIN');
            try {
                await client.query(sql);
                await client.query('COMMIT');
            } catch (err) {
                await client.query('ROLLBACK');
                throw new Error(`Migration ${file} failed: ${err.message}`);
            }
            log(`Applied ${file}`);
        }
    } finally {
        await client.end();
    }
}

module.exports = { run_migrations, migration_files };
