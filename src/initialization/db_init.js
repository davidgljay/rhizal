
const fs = require('fs');
const http = require('http');
const path = require('path');
const yaml = require('js-yaml');
const { Client } = require('pg');

const wipe_db = async () => {
    const client = new Client({
        host: process.env.PGHOST || 'postgres',
        port: process.env.PGPORT ? parseInt(process.env.PGPORT) : 5432,
        user: process.env.PGUSER || 'postgres',
        password: process.env.POSTGRES_PASSWORD || 'postgres',
        database: process.env.PGDATABASE || 'postgres',
    });
    await client.connect();
    await client.query('DROP SCHEMA public CASCADE;');
    await client.query('CREATE SCHEMA public;');
    await client.end();
}



const schema_exists = async () => {
    const client = new Client({
        host: process.env.PGHOST || 'postgres',
        port: process.env.PGPORT ? parseInt(process.env.PGPORT) : 5432,
        user: process.env.PGUSER || 'postgres',
        password: process.env.POSTGRES_PASSWORD || 'postgres',
        database: process.env.PGDATABASE || 'postgres',
    });
    await client.connect();
    const result = await client.query(
        `SELECT 1 FROM information_schema.routines
         WHERE routine_schema = 'public' AND routine_name = 'set_current_timestamp_updated_at'`
    );
    await client.end();
    return result.rowCount > 0;
};

const load_sql_schema = async () => {
    const sqlFilePath = path.join(__dirname, 'rhizal_schema.sql');
    const sql = fs.readFileSync(sqlFilePath, 'utf8');
    const client = new Client({
    host: process.env.PGHOST || 'postgres',
    port: process.env.PGPORT ? parseInt(process.env.PGPORT) : 5432,
    user: process.env.PGUSER || 'postgres',
    password: process.env.POSTGRES_PASSWORD || 'postgres',
    database: process.env.PGDATABASE || 'postgres',
    });

    try {
        await client.connect();
        await client.query(sql);
        console.log('SQL schema loaded successfully.');
    } catch (err) {
        await client.end();
        throw err;
    }
    await client.end();
};

const upload_metadata = async () => {
    const metadataFilePath = path.join(__dirname, 'hasura_rhizal_metadata.json');
    const metadata = fs.readFileSync(metadataFilePath, 'utf8');
    const postData = JSON.stringify({
        type: "replace_metadata",
        args: JSON.parse(metadata)
    });
    
    const options = {
        hostname: 'graphql-engine',
        port: 8080,
        path: '/v1/metadata',
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(postData),
            'x-hasura-admin-secret': process.env.HASURA_GRAPHQL_ADMIN_SECRET
        }
    };

    // Wrap the request in a Promise so we can await it
    await new Promise((resolve, reject) => {
        const req = http.request(options, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                data += chunk;
            });
            res.on('end', () => {
                if (res.statusCode !== 200) {
                    reject(new Error(`Hasura refused the metadata (${res.statusCode}): ${data}`));
                    return;
                }
                console.log('Metadata Response:', data);
                resolve();
            });
        });

        req.on('error', (e) => {
            console.error(`Problem with metadata request: ${e.message}`);
            reject(e);
        });

    req.write(postData);
    req.end();   
    });
};

const create_system = async () => {
    return new Promise((resolve, reject) => {
        // Mutation to create the system community
        const createCommunityMutation = JSON.stringify({
            query: `
                mutation CreateSystemCommunity {
                  insert_communities_one(object: {
                    bot_phone: "system",
                    name: "system",
                    description: "Used for system scripts and functions."
                  }) {
                    id
                  }
                }
            `
        });

        const options = {
            hostname: 'graphql-engine',
            port: 8080,
            path: '/v1/graphql',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(createCommunityMutation),
                'x-hasura-admin-secret': process.env.HASURA_GRAPHQL_ADMIN_SECRET
            }
        };

        const req = http.request(options, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
            data += chunk;
        });
        res.on('end', () => {
            try {
                const response = JSON.parse(data);
                const community_id = response.data && response.data.insert_communities_one && response.data.insert_communities_one.id;
                if (!community_id) {
                    console.error('Failed to create system community or retrieve id:', data);
                    reject(new Error('Failed to create system community'));
                    return;
                }

                // Now create the announcement script for this community
                const announcementScript = fs.readFileSync(path.join(__dirname, '../../scripts_config/announcement_script.yml'), 'utf8');
                const scriptJson = JSON.stringify(yaml.load(announcementScript));
                const announcementMutation = JSON.stringify({
                    query: `
                        mutation AnnouncementScript($community_id: uuid!, $script_json: String!) {
                          insert_scripts_one(
                            object: {
                              community_id: $community_id, 
                              name: "announcement", 
                              script_json: $script_json
                            }
                          ) {
                            id
                          }
                        }
                    `,
                    variables: {
                        community_id: community_id,
                        script_json: scriptJson
                    }
                });

                const scriptOptions = {
                    hostname: 'graphql-engine',
                    port: 8080,
                    path: '/v1/graphql',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(announcementMutation),
                        'x-hasura-admin-secret': process.env.HASURA_GRAPHQL_ADMIN_SECRET
                    }
                };

                const scriptReq = http.request(scriptOptions, (scriptRes) => {
                    let scriptData = '';
                    scriptRes.setEncoding('utf8');
                    scriptRes.on('data', (chunk) => {
                        scriptData += chunk;
                    });
                    scriptRes.on('end', () => {
                        try {
                            const scriptResponse = JSON.parse(scriptData);
                            if (scriptResponse.data && scriptResponse.data.insert_scripts_one && scriptResponse.data.insert_scripts_one.id) {
                                console.log('Announcement script created with id:', scriptResponse.data.insert_scripts_one.id);
                            } else {
                                console.error('Failed to create announcement script:', scriptData);
                            }
                            // Resolve the promise after script creation completes
                            resolve();
                        } catch (err) {
                            console.error('Error parsing announcement script response:', err, scriptData);
                            reject(err);
                        }
                    });
                });

                scriptReq.on('error', (e) => {
                    console.error(`Problem with announcement script request: ${e.message}`);
                    reject(e);
                });

                scriptReq.write(announcementMutation);
                scriptReq.end();

            } catch (err) {
                console.error('Error parsing create community response:', err, data);
                reject(err);
            }
        });
    });

        req.on('error', (e) => {
            console.error(`Problem with create community request: ${e.message}`);
            reject(e);
        });

        req.write(createCommunityMutation);
        req.end();
    });
};


//TODO: Upload and associate community scripts 

// Export functions for testing
module.exports = {
    schema_exists,
    load_sql_schema,
    upload_metadata,
    create_system,
    wipe_db
};




