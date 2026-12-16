// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.
import * as archiver from 'archiver';
import * as assert from 'assert';
import * as sinon from 'sinon';
import { PassThrough } from 'stream';
import * as vscode from 'vscode';
import { _gitHubTimings } from '../../../commands/gitHubSkillSource';
import { _fs, installSkill, parseSkillInstallRequest, SkillInstallRequest } from '../../../commands/installSkill';
import { UiStrings } from '../../../uiStrings';

const githubSourceUrl = 'https://github.com/owner/repo/tree/main/skills/mine';
const enterpriseSourceUrl = 'https://cencora.ghe.com/org/repo/tree/main/skills/brief';
const enterpriseListing = [{ type: 'file', name: 'SKILL.md', path: 'skills/brief/SKILL.md', size: 4, download_url: 'https://cencora.ghe.com/raw/brief' }];
const notFound = { ok: false, status: 404, statusText: 'Not Found' } as any;
const unauthorized = { ok: false, status: 401, statusText: 'Unauthorized' } as any;
const apiCenter = {
    dataApiHost: 'contoso.data.eastus.azure-apicenter.ms',
    workspace: 'default',
    clientId: '00000000-0000-0000-0000-000000000001',
    tenantId: '00000000-0000-0000-0000-000000000002',
};

async function createZip(files: Record<string, string>): Promise<Buffer> {
    const archive = archiver('zip');
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    const done = new Promise<Buffer>((resolve, reject) => {
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        archive.on('error', reject);
    });
    archive.pipe(stream);
    for (const [name, content] of Object.entries(files)) {
        archive.append(content, { name });
    }
    await archive.finalize();
    return done;
}

function zipResponse(zip: Buffer) {
    return { ok: true, status: 200, arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) } as any;
}

function listingResponse(entries: object[]) {
    return { ok: true, status: 200, json: async () => entries } as any;
}

function fileResponse() {
    return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) } as any;
}

describe('installSkill', () => {
    let sandbox: sinon.SinonSandbox;
    let withProgressStub: sinon.SinonStub;
    let showErrorMessageStub: sinon.SinonStub;
    let showInformationMessageStub: sinon.SinonStub;
    let showWarningMessageStub: sinon.SinonStub;
    let getSessionStub: sinon.SinonStub;
    let createDirectoryStub: sinon.SinonStub;
    let writeFileStub: sinon.SinonStub;
    let fetchStub: sinon.SinonStub;

    before(() => {
        sandbox = sinon.createSandbox();
    });

    beforeEach(() => {
        showErrorMessageStub = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
        showInformationMessageStub = sandbox.stub(vscode.window, 'showInformationMessage').resolves();
        showWarningMessageStub = sandbox.stub(vscode.window, 'showWarningMessage').resolves(UiStrings.SkillInstallConfirmButton as any);
        getSessionStub = sandbox.stub(vscode.authentication, 'getSession').resolves({ accessToken: 'token' } as any);
        createDirectoryStub = sandbox.stub(_fs, 'createDirectory').resolves();
        writeFileStub = sandbox.stub(_fs, 'writeFile').resolves();

        // Simulate withProgress executing the task immediately
        withProgressStub = sandbox.stub(vscode.window, 'withProgress').callsFake(
            async (_options: any, task: (progress: any, token: any) => Thenable<any>) => task({ report: () => { } }, {} as any)
        );

        // Stub global fetch
        fetchStub = sandbox.stub(globalThis, 'fetch' as any);

        sandbox.stub(_gitHubTimings, 'configurationChangeTimeoutMs').value(0);
        sandbox.stub(_gitHubTimings, 'providerSettleMs').value(0);
    });

    afterEach(() => {
        sandbox.restore();
    });

    function openWorkspace() {
        sandbox.stub(vscode.workspace, 'workspaceFolders').value([
            { uri: vscode.Uri.file('/fake/workspace'), name: 'workspace', index: 0 }
        ]);
    }

    function acceptAllPrompts() {
        showWarningMessageStub.callsFake(async (_message: string, _options: vscode.MessageOptions, ...items: string[]) => items[0]);
    }

    /** Fakes the GitHub Authentication settings; multiInstance selects VS Code versions that support 'github-enterprise.uris'. */
    function stubEnterpriseSettings(settings: { multiInstance: boolean; uris?: string[]; uri?: string }): sinon.SinonStub {
        const values: Record<string, unknown> = { 'github-enterprise.uris': settings.uris, 'github-enterprise.uri': settings.uri };
        const update = sandbox.stub().callsFake(async (key: string, value: unknown) => {
            values[key] = value;
        });
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: (key: string) => values[key],
            inspect: (key: string) => ({ key, defaultValue: settings.multiInstance ? [] : undefined, globalValue: values[key] }),
            update,
        } as any);
        return update;
    }

    function authorizationHeader(call: number): string | undefined {
        return fetchStub.getCall(call).args[1]?.headers?.Authorization;
    }

    function writtenPaths(): string[] {
        return writeFileStub.getCalls().map((call) => (call.args[0] as vscode.Uri).path.split('/.github/skills/')[1]).sort();
    }

    it('parses API Center coordinates only when host, client ID and tenant ID are all present', () => {
        const full = parseSkillInstallRequest(new URLSearchParams({ name: 'my-skill', dataApiHost: apiCenter.dataApiHost, clientId: 'c', tenantId: 't', version: 'v1' }));
        assert.deepStrictEqual(full.apiCenter, { dataApiHost: apiCenter.dataApiHost, clientId: 'c', tenantId: 't', workspace: 'default', version: 'v1' });

        const partial = parseSkillInstallRequest(new URLSearchParams({ name: 'my-skill', sourceUrl: githubSourceUrl, dataApiHost: apiCenter.dataApiHost }));
        assert.strictEqual(partial.apiCenter, undefined);
        assert.strictEqual(partial.sourceUrl, githubSourceUrl);
    });

    it('shows error when no source is provided', async () => {
        await installSkill({ name: 'my-skill' });
        sandbox.assert.calledOnce(showErrorMessageStub);
        sandbox.assert.notCalled(withProgressStub);
    });

    it('shows error when name is missing', async () => {
        await installSkill({ sourceUrl: githubSourceUrl, name: '' });
        sandbox.assert.calledOnce(showErrorMessageStub);
        sandbox.assert.notCalled(withProgressStub);
    });

    it('rejects names that would escape the skills folder', async () => {
        openWorkspace();
        await installSkill({ sourceUrl: githubSourceUrl, name: '../outside' });
        sandbox.assert.calledOnce(showErrorMessageStub);
        sandbox.assert.notCalled(showWarningMessageStub);
        sandbox.assert.notCalled(withProgressStub);
    });

    it('rejects API Center hosts that are not API Center data endpoints without requesting a token', async () => {
        openWorkspace();
        await installSkill({ name: 'my-skill', apiCenter: { ...apiCenter, dataApiHost: 'attacker.example.com' } });
        sandbox.assert.calledOnce(showErrorMessageStub);
        sandbox.assert.notCalled(getSessionStub);
        sandbox.assert.notCalled(fetchStub);
    });

    it('shows error when no workspace folder is open', async () => {
        sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
        await installSkill({ sourceUrl: githubSourceUrl, name: 'my-skill' });
        sandbox.assert.calledOnce(showErrorMessageStub);
        sandbox.assert.notCalled(withProgressStub);
    });

    it('does nothing when the user declines the confirmation', async () => {
        openWorkspace();
        showWarningMessageStub.resolves(undefined);
        await installSkill({ sourceUrl: githubSourceUrl, name: 'my-skill' });
        sandbox.assert.notCalled(withProgressStub);
        sandbox.assert.notCalled(fetchStub);
    });

    it('installs the skill package from API Center using an API Center token', async () => {
        openWorkspace();
        fetchStub.resolves(zipResponse(await createZip({ 'SKILL.md': '# skill', 'scripts/run.py': 'print(1)' })));

        await installSkill({ name: 'my-skill', sourceUrl: githubSourceUrl, apiCenter: { ...apiCenter, version: 'v1' } });

        sandbox.assert.calledOnce(fetchStub);
        const [url, init] = fetchStub.getCall(0).args;
        assert.strictEqual(url, 'https://contoso.data.eastus.azure-apicenter.ms/workspaces/default/skills/my-skill/versions/v1/download');
        assert.strictEqual(init.method, 'POST');
        assert.strictEqual(init.headers.Authorization, 'Bearer token');
        assert.ok((getSessionStub.getCall(0).args[1] as string[]).includes(`VSCODE_CLIENT_ID:${apiCenter.clientId}`));
        assert.deepStrictEqual(writtenPaths(), ['my-skill/SKILL.md', 'my-skill/scripts/run.py']);
        sandbox.assert.calledOnce(showInformationMessageStub);
        sandbox.assert.notCalled(showErrorMessageStub);
    });

    it('rejects an API Center package without a root skill definition', async () => {
        openWorkspace();
        fetchStub.resolves(zipResponse(await createZip({ 'nested/SKILL.md': '# skill' })));

        await installSkill({ name: 'my-skill', apiCenter });

        sandbox.assert.notCalled(writeFileStub);
        sandbox.assert.calledOnce(showErrorMessageStub);
    });

    it('falls back to the GitHub source when API Center has no stored files', async () => {
        openWorkspace();
        fetchStub
            .onFirstCall().resolves({ ok: false, status: 404, statusText: 'Not Found' } as any)
            .onSecondCall().resolves({ ok: true, json: async () => [{ type: 'file', name: 'SKILL.md', path: 'skills/mine/SKILL.md', download_url: 'https://raw.githubusercontent.com/x' }] } as any)
            .onThirdCall().resolves({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) } as any);

        const request: SkillInstallRequest = { name: 'my-skill', sourceUrl: githubSourceUrl, apiCenter };
        await installSkill(request);

        assert.strictEqual(fetchStub.callCount, 3);
        assert.ok((fetchStub.getCall(1).args[0] as string).startsWith('https://api.github.com/repos/owner/repo/contents/skills/mine'));
        assert.deepStrictEqual(writtenPaths(), ['my-skill/SKILL.md']);
        sandbox.assert.calledOnce(showInformationMessageStub);
    });

    it('shows error when API Center has no stored files and there is no GitHub source', async () => {
        openWorkspace();
        fetchStub.resolves({ ok: false, status: 404, statusText: 'Not Found' } as any);

        await installSkill({ name: 'my-skill', apiCenter });

        sandbox.assert.calledOnce(fetchStub);
        sandbox.assert.notCalled(writeFileStub);
        sandbox.assert.calledOnce(showErrorMessageStub);
    });

    it('downloads files from GitHub and shows success message on happy path', async () => {
        openWorkspace();

        const fakeContents = [
            { type: 'file', name: 'skill.md', path: 'skills/mine/skill.md', download_url: 'https://raw.githubusercontent.com/owner/repo/main/skills/mine/skill.md' },
            { type: 'file', name: 'config.json', path: 'skills/mine/config.json', download_url: 'https://raw.githubusercontent.com/owner/repo/main/skills/mine/config.json' },
        ];

        fetchStub
            .onFirstCall().resolves({ ok: true, json: async () => fakeContents } as any)
            .onSecondCall().resolves({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) } as any)
            .onThirdCall().resolves({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) } as any);

        await installSkill({ sourceUrl: githubSourceUrl, name: 'my-skill' });

        sandbox.assert.calledOnce(withProgressStub);
        sandbox.assert.notCalled(getSessionStub);
        assert.equal(fetchStub.callCount, 3);
        assert.equal(createDirectoryStub.callCount, 1); // targetDir created once before the loop
        assert.equal(writeFileStub.callCount, 2);
        sandbox.assert.calledOnce(showInformationMessageStub);
    });

    it('rejects GitHub entries whose paths escape the skill folder', async () => {
        openWorkspace();
        fetchStub.resolves({ ok: true, arrayBuffer: async () => new ArrayBuffer(1) } as any);
        fetchStub.onFirstCall().resolves({ ok: true, json: async () => [
            { type: 'file', name: 'SKILL.md', path: 'skills/mine/SKILL.md', download_url: 'https://raw.githubusercontent.com/a' },
            { type: 'file', name: 'x', path: '../x', download_url: 'https://raw.githubusercontent.com/b' },
        ] } as any);

        await installSkill({ sourceUrl: githubSourceUrl, name: 'my-skill' });

        sandbox.assert.notCalled(writeFileStub);
        sandbox.assert.calledOnce(showErrorMessageStub);
    });

    it('shows error message when GitHub API request fails', async () => {
        openWorkspace();
        fetchStub.resolves({ ok: false, status: 404, statusText: 'Not Found' } as any);

        await installSkill({ sourceUrl: githubSourceUrl, name: 'my-skill' });

        sandbox.assert.calledOnce(withProgressStub);
        sandbox.assert.calledOnce(showErrorMessageStub);
        sandbox.assert.notCalled(showInformationMessageStub);
    });

    it('shows error message when sourceUrl is not a GitHub tree URL', async () => {
        openWorkspace();

        await installSkill({ sourceUrl: 'https://example.com/not-github', name: 'my-skill' });

        sandbox.assert.calledOnce(withProgressStub); // withProgress is called; URL parsing fails inside
        sandbox.assert.calledOnce(showErrorMessageStub);
        sandbox.assert.notCalled(showInformationMessageStub);
    });

    it('rejects shared parent directories that do not contain a root skill definition without recursing', async () => {
        openWorkspace();

        const parentDirectoryContents = [
            { type: 'dir', name: 'skill-a', path: 'skills/skill-a', download_url: '' },
            { type: 'dir', name: 'skill-b', path: 'skills/skill-b', download_url: '' },
        ];

        fetchStub.onFirstCall().resolves({ ok: true, json: async () => parentDirectoryContents } as any);

        await installSkill({ sourceUrl: 'https://github.com/owner/repo/tree/main/skills', name: 'my-skill' });

        sandbox.assert.calledOnce(withProgressStub);
        assert.equal(fetchStub.callCount, 1);
        sandbox.assert.notCalled(createDirectoryStub);
        sandbox.assert.notCalled(writeFileStub);
        sandbox.assert.calledOnce(showErrorMessageStub);
        sandbox.assert.notCalled(showInformationMessageStub);
    });

    it('finds GitHub branches whose names contain slashes', async () => {
        openWorkspace();
        fetchStub.resolves(fileResponse());
        fetchStub.onCall(0).resolves(notFound);
        fetchStub.onCall(1).resolves(listingResponse([{ type: 'file', name: 'SKILL.md', path: 'skills/mine/SKILL.md', download_url: 'https://raw.githubusercontent.com/x' }]));

        await installSkill({ name: 'my-skill', sourceUrl: 'https://github.com/owner/repo/tree/feature/x/skills/mine' });

        assert.strictEqual(fetchStub.getCall(1).args[0], 'https://api.github.com/repos/owner/repo/contents/skills/mine?ref=feature%2Fx');
        sandbox.assert.notCalled(getSessionStub);
        assert.deepStrictEqual(writtenPaths(), ['my-skill/SKILL.md']);
    });

    it('signs in to GitHub for private repositories and never forwards the token to another origin', async () => {
        openWorkspace();
        fetchStub.onCall(0).resolves(notFound);
        fetchStub.onCall(1).resolves(listingResponse([{ type: 'file', name: 'SKILL.md', path: 'SKILL.md', size: 4, download_url: 'https://raw.githubusercontent.com/owner/repo/main/SKILL.md' }]));
        fetchStub.onCall(2).resolves({ ok: false, status: 302, statusText: 'Found', headers: new Headers({ location: 'https://objects.githubusercontent.com/skill' }) } as any);
        fetchStub.onCall(3).resolves(fileResponse());

        await installSkill({ name: 'my-skill', sourceUrl: 'https://github.com/owner/repo/blob/main/SKILL.md' });

        assert.deepStrictEqual(getSessionStub.getCall(0).args, ['github', ['repo'], { createIfNone: true }]);
        assert.strictEqual(authorizationHeader(0), undefined);
        assert.strictEqual(authorizationHeader(1), 'Bearer token');
        assert.strictEqual(fetchStub.getCall(2).args[0], 'https://api.github.com/repos/owner/repo/contents/SKILL.md?ref=main');
        assert.strictEqual(authorizationHeader(2), 'Bearer token');
        assert.strictEqual(fetchStub.getCall(3).args[0], 'https://objects.githubusercontent.com/skill');
        assert.strictEqual(authorizationHeader(3), undefined);
        assert.deepStrictEqual(writtenPaths(), ['my-skill/SKILL.md']);
    });

    it('rejects GitHub skills that exceed the package size limit before downloading', async () => {
        openWorkspace();
        fetchStub.onCall(0).resolves(listingResponse([{ type: 'file', name: 'SKILL.md', path: 'skills/mine/SKILL.md', size: 51 * 1024 * 1024, download_url: 'https://raw.githubusercontent.com/x' }]));

        await installSkill({ name: 'my-skill', sourceUrl: githubSourceUrl });

        sandbox.assert.calledOnce(fetchStub);
        sandbox.assert.notCalled(writeFileStub);
        sandbox.assert.calledWith(showErrorMessageStub, vscode.l10n.t(UiStrings.SkillInstallFailed, 'my-skill', UiStrings.SkillInstallPackageTooLarge));
    });

    it('adds a GitHub Enterprise instance to the settings with consent and downloads with its token', async () => {
        openWorkspace();
        acceptAllPrompts();
        const update = stubEnterpriseSettings({ multiInstance: true, uri: 'https://github.contoso.com' });
        sandbox.stub(vscode.authentication, 'getAccounts').resolves([]);
        getSessionStub.resolves({ accessToken: 'ghe-token', account: { id: '1', label: 'alice - cencora.ghe.com' } } as any);
        fetchStub.onCall(0).resolves(unauthorized);
        fetchStub.onCall(1).resolves(listingResponse(enterpriseListing));
        fetchStub.onCall(2).resolves(fileResponse());

        await installSkill({ name: 'exec-morning-brief', sourceUrl: enterpriseSourceUrl });

        sandbox.assert.calledTwice(showWarningMessageStub);
        // The legacy single-instance value is carried over, as it stops applying once 'github-enterprise.uris' is set.
        assert.deepStrictEqual(update.getCall(0).args, ['github-enterprise.uris', ['https://github.contoso.com', 'https://cencora.ghe.com'], vscode.ConfigurationTarget.Global]);
        const [providerId, scopes, options] = getSessionStub.getCall(0).args;
        assert.strictEqual(providerId, 'github-enterprise');
        assert.deepStrictEqual(scopes, ['repo']);
        assert.ok(options.forceNewSession);
        assert.strictEqual(options.clearSessionPreference, true);
        assert.strictEqual(authorizationHeader(0), undefined);
        assert.strictEqual(fetchStub.getCall(1).args[0], 'https://api.cencora.ghe.com/repos/org/repo/contents/skills/brief?ref=main');
        assert.strictEqual(fetchStub.getCall(2).args[0], 'https://api.cencora.ghe.com/repos/org/repo/contents/skills/brief/SKILL.md?ref=main');
        assert.strictEqual(authorizationHeader(2), 'Bearer ghe-token');
        assert.deepStrictEqual(writtenPaths(), ['exec-morning-brief/SKILL.md']);
        sandbox.assert.calledOnce(showInformationMessageStub);
    });

    it('uses the signed-in account of a configured GitHub Enterprise instance', async () => {
        openWorkspace();
        const update = stubEnterpriseSettings({ multiInstance: true, uris: ['https://github.contoso.com', 'https://cencora.ghe.com/'] });
        const account = { id: '2', label: 'alice - cencora.ghe.com' };
        sandbox.stub(vscode.authentication, 'getAccounts').resolves([{ id: '1', label: 'alice - github.contoso.com' }, account]);
        getSessionStub.resolves({ accessToken: 'ghe-token', account } as any);
        fetchStub.resolves(fileResponse());
        fetchStub.onCall(0).resolves(notFound);
        fetchStub.onCall(1).resolves(notFound);
        fetchStub.onCall(2).resolves(notFound);
        fetchStub.onCall(3).resolves(listingResponse(enterpriseListing));

        await installSkill({ name: 'exec-morning-brief', sourceUrl: enterpriseSourceUrl });

        sandbox.assert.notCalled(update);
        sandbox.assert.calledOnce(showWarningMessageStub);
        assert.deepStrictEqual(getSessionStub.getCall(0).args, ['github-enterprise', ['repo'], { createIfNone: true, account }]);
        assert.strictEqual(authorizationHeader(3), 'Bearer ghe-token');
        sandbox.assert.calledOnce(showInformationMessageStub);
    });

    it('rejects a session of another GitHub Enterprise instance without using its token', async () => {
        openWorkspace();
        stubEnterpriseSettings({ multiInstance: true, uris: ['https://github.contoso.com', 'https://cencora.ghe.com'] });
        sandbox.stub(vscode.authentication, 'getAccounts').resolves([]);
        getSessionStub.resolves({ accessToken: 'other-token', account: { id: '1', label: 'alice - github.contoso.com' } } as any);
        fetchStub.resolves(unauthorized);

        await installSkill({ name: 'exec-morning-brief', sourceUrl: enterpriseSourceUrl });

        sandbox.assert.calledOnce(fetchStub);
        sandbox.assert.notCalled(writeFileStub);
        sandbox.assert.calledWith(showErrorMessageStub, sinon.match('alice - github.contoso.com'));
    });

    it('does not change settings or sign in when the user declines adding a GitHub Enterprise instance', async () => {
        openWorkspace();
        showWarningMessageStub.callsFake(async (_message: string, _options: vscode.MessageOptions, ...items: string[]) =>
            items[0] === UiStrings.SkillInstallConfirmButton ? items[0] : undefined);
        const update = stubEnterpriseSettings({ multiInstance: true });
        fetchStub.resolves(unauthorized);

        await installSkill({ name: 'exec-morning-brief', sourceUrl: enterpriseSourceUrl });

        sandbox.assert.notCalled(update);
        sandbox.assert.notCalled(getSessionStub);
        sandbox.assert.calledWith(showErrorMessageStub, sinon.match(UiStrings.SkillInstallGitHubEnterpriseSignInCancelled));
    });

    it('configures the single GitHub Enterprise instance of older VS Code versions with consent', async () => {
        openWorkspace();
        acceptAllPrompts();
        const update = stubEnterpriseSettings({ multiInstance: false });
        getSessionStub.resolves({ accessToken: 'ghe-token', account: { id: '1', label: 'alice' } } as any);
        fetchStub.resolves(fileResponse());
        fetchStub.onCall(0).resolves(unauthorized);
        fetchStub.onCall(1).resolves(listingResponse(enterpriseListing));

        await installSkill({ name: 'exec-morning-brief', sourceUrl: enterpriseSourceUrl });

        assert.deepStrictEqual(update.getCall(0).args, ['github-enterprise.uri', 'https://cencora.ghe.com', vscode.ConfigurationTarget.Global]);
        assert.deepStrictEqual(getSessionStub.getCall(0).args, ['github-enterprise', ['repo'], { createIfNone: true }]);
        sandbox.assert.calledOnce(showInformationMessageStub);
    });

    it('does not repoint the single GitHub Enterprise instance of older VS Code versions', async () => {
        openWorkspace();
        const update = stubEnterpriseSettings({ multiInstance: false, uri: 'https://github.contoso.com' });
        fetchStub.resolves(unauthorized);

        await installSkill({ name: 'exec-morning-brief', sourceUrl: enterpriseSourceUrl });

        sandbox.assert.notCalled(update);
        sandbox.assert.notCalled(getSessionStub);
        sandbox.assert.calledWith(showErrorMessageStub, sinon.match('https://github.contoso.com'));
    });
});
