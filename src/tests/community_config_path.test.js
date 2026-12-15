const fs = require('fs');
const path = require('path');
const { community_config_path } = require('../initialization/community_config_path');

describe('community_config_path', () => {
    afterEach(() => jest.restoreAllMocks());

    it('uses community_config.local.yml when it exists', () => {
        jest.spyOn(fs, 'existsSync').mockImplementation(p => p.endsWith('community_config.local.yml'));
        expect(path.basename(community_config_path())).toBe('community_config.local.yml');
    });

    it('falls back to the tracked community_config.yml', () => {
        jest.spyOn(fs, 'existsSync').mockReturnValue(false);
        expect(path.basename(community_config_path())).toBe('community_config.yml');
    });
});
