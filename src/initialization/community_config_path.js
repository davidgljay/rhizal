const fs = require('fs');
const path = require('path');

// scripts_config/community_config.local.yml (gitignored) takes precedence over the tracked
// community_config.yml. Keep a deployment's real settings (bot phone number, username) in the
// local file so the server's checkout stays clean and `git pull --ff-only` keeps working.
function community_config_path() {
    const dir = path.join(__dirname, '../../scripts_config');
    const local = path.join(dir, 'community_config.local.yml');
    if (local && fs.existsSync(local)) {
        return local;
    }
    return path.join(dir, 'community_config.yml');
}

module.exports = { community_config_path };
