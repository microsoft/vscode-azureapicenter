// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.
import * as assert from 'assert';
import { parseGitHubSkillUrl } from '../../../commands/gitHubSkillSource';

describe('parseGitHubSkillUrl', () => {
    it('resolves the API endpoint of github.com, GitHub Enterprise Cloud and GitHub Enterprise Server', () => {
        assert.deepStrictEqual(parseGitHubSkillUrl('https://github.com/owner/repo/tree/main/skills/mine')?.host,
            { name: 'github.com', apiBaseUrl: 'https://api.github.com', isEnterprise: false });
        assert.deepStrictEqual(parseGitHubSkillUrl('https://Contoso.ghe.com/owner/repo/tree/main/skills/mine')?.host,
            { name: 'contoso.ghe.com', apiBaseUrl: 'https://api.contoso.ghe.com', isEnterprise: true });
        assert.deepStrictEqual(parseGitHubSkillUrl('https://github.contoso.com/owner/repo/tree/main/skills/mine')?.host,
            { name: 'github.contoso.com', apiBaseUrl: 'https://github.contoso.com/api/v3', isEnterprise: true });
    });

    it('splits the path into every possible ref and folder, shortest ref first', () => {
        const location = parseGitHubSkillUrl('https://github.com/owner/repo/tree/feature/x/skills/my%20skill');
        assert.strictEqual(location?.owner, 'owner');
        assert.strictEqual(location?.repo, 'repo');
        assert.deepStrictEqual(location?.candidates, [
            { ref: 'feature', folderPath: 'x/skills/my skill' },
            { ref: 'feature/x', folderPath: 'skills/my skill' },
            { ref: 'feature/x/skills', folderPath: 'my skill' },
            { ref: 'feature/x/skills/my skill', folderPath: '' },
        ]);
    });

    it('resolves the folder of a skill definition file URL', () => {
        assert.deepStrictEqual(parseGitHubSkillUrl('https://cencora.ghe.com/org/repo/blob/main/skills/brief/SKILL.md')?.candidates[0], { ref: 'main', folderPath: 'skills/brief' });
        assert.deepStrictEqual(parseGitHubSkillUrl('https://github.com/owner/repo/blob/main/skill.json')?.candidates, [{ ref: 'main', folderPath: '' }]);
    });

    it('rejects URLs that are not GitHub folders', () => {
        for (const url of [
            'not a url',
            'https://example.com/not-github',
            'http://github.com/owner/repo/tree/main/skills/mine',
            'https://user@github.com/owner/repo/tree/main/skills/mine',
            'https://github.com:8443/owner/repo/tree/main/skills/mine',
            'https://github.com/owner/repo/tree',
            'https://github.com/owner/repo/commits/main',
            'https://github.com/owner/repo/blob/main/skills/mine/README.md',
            'https://github.com/owner/repo/tree/main/skills%2Fmine',
            'https://api.github.com/repos/owner/repo/contents/skills/mine',
            'https://raw.githubusercontent.com/owner/repo/main/skills/mine/SKILL.md',
            'https://ghe.com/owner/repo/tree/main/skills/mine',
            'https://api.contoso.ghe.com/owner/repo/tree/main/skills/mine',
            'https://localhost/owner/repo/tree/main/skills/mine',
            'https://10.0.0.1/owner/repo/tree/main/skills/mine',
        ]) {
            assert.strictEqual(parseGitHubSkillUrl(url), undefined, url);
        }
    });
});
