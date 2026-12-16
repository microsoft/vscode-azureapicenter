// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.
import * as vscode from 'vscode';
import { UiStrings } from '../uiStrings';

const GITHUB_PROVIDER_ID = 'github';
const GITHUB_ENTERPRISE_PROVIDER_ID = 'github-enterprise';
// Multi-instance setting of the built-in GitHub Authentication extension; older VS Code versions only support the single-instance setting.
const ENTERPRISE_URIS_SETTING = 'github-enterprise.uris';
const ENTERPRISE_URI_SETTING = 'github-enterprise.uri';
const GITHUB_SCOPES = ['repo'];
const GHE_CLOUD_SUFFIX = '.ghe.com';
const USER_AGENT = 'vscode-azureapicenter';
// Branch names may contain '/', so a URL path is split into ref and folder in several ways; cap how many splits are tried.
const MAX_REF_SEGMENTS = 10;
const MAX_REDIRECTS = 3;
const HOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const OWNER_OR_REPO_PATTERN = /^[A-Za-z0-9_.-]+$/;
const SKILL_DEFINITION_FILE_PATTERN = /^skill\.(md|json)$/i;

export interface GitHubHost {
    /** Web host name, for example github.com, contoso.ghe.com or github.contoso.com. */
    readonly name: string;
    readonly apiBaseUrl: string;
    readonly isEnterprise: boolean;
}

export interface GitHubFolderCandidate {
    readonly ref: string;
    readonly folderPath: string;
}

export interface GitHubSkillLocation {
    readonly host: GitHubHost;
    readonly owner: string;
    readonly repo: string;
    /** Possible ref and folder splits of the URL path, shortest ref first. */
    readonly candidates: readonly GitHubFolderCandidate[];
}

export interface GitHubContentEntry {
    name: string;
    path: string;
    type: string;
    size?: number;
    download_url?: string | null;
}

export class GitHubApiError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
    }
}

// Exported for testing only
export const _gitHubTimings = {
    configurationChangeTimeoutMs: 3000,
    providerSettleMs: 500,
};

/**
 * Parses a GitHub or GitHub Enterprise folder URL (`https://{host}/{owner}/{repo}/tree/{ref}/{path}`) or a URL of the
 * skill definition file in that folder (`https://{host}/{owner}/{repo}/blob/{ref}/{path}/SKILL.md`).
 * Returns undefined when the URL is not a supported GitHub location.
 */
export function parseGitHubSkillUrl(sourceUrl: string): GitHubSkillLocation | undefined {
    let url: URL;
    try {
        url = new URL(sourceUrl);
    } catch {
        return undefined;
    }

    if (url.protocol !== 'https:' || url.username || url.password || url.port) {
        return undefined;
    }

    const host = toGitHubHost(url.hostname);
    if (!host) {
        return undefined;
    }

    let segments: string[];
    try {
        segments = url.pathname.replace(/\/$/, '').split('/').slice(1).map(decodeURIComponent);
    } catch {
        return undefined;
    }

    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || /[/\\]/.test(segment))) {
        return undefined;
    }

    const [owner, repoSegment, kind, ...rest] = segments;
    const repo = repoSegment?.replace(/\.git$/i, '');
    if (!owner || !repo || !OWNER_OR_REPO_PATTERN.test(owner) || !OWNER_OR_REPO_PATTERN.test(repo) || (kind !== 'tree' && kind !== 'blob')) {
        return undefined;
    }

    if (kind === 'blob') {
        const fileName = rest.pop();
        if (!fileName || !SKILL_DEFINITION_FILE_PATTERN.test(fileName)) {
            return undefined;
        }
    }

    if (rest.length === 0) {
        return undefined;
    }

    const candidates: GitHubFolderCandidate[] = [];
    for (let i = 1; i <= Math.min(rest.length, MAX_REF_SEGMENTS); i++) {
        candidates.push({ ref: rest.slice(0, i).join('/'), folderPath: rest.slice(i).join('/') });
    }

    return { host, owner, repo, candidates };
}

function toGitHubHost(hostname: string): GitHubHost | undefined {
    const name = hostname.toLowerCase().replace(/\.$/, '');
    if (name === 'github.com' || name === 'www.github.com') {
        return { name: 'github.com', apiBaseUrl: 'https://api.github.com', isEnterprise: false };
    }

    const labels = name.split('.');
    const topLevelLabel = labels[labels.length - 1];
    if (labels.length < 2
        || labels.some((label) => !HOST_LABEL_PATTERN.test(label))
        || /^\d+$/.test(topLevelLabel)
        || topLevelLabel === 'localhost'
        || name === 'ghe.com'
        || name.endsWith('.github.com')
        || name === 'githubusercontent.com' || name.endsWith('.githubusercontent.com')) {
        return undefined;
    }

    if (name.endsWith(GHE_CLOUD_SUFFIX)) {
        // GitHub Enterprise Cloud with data residency: https://{subdomain}.ghe.com, API at https://api.{subdomain}.ghe.com
        const subdomain = name.slice(0, -GHE_CLOUD_SUFFIX.length);
        if (!subdomain || subdomain.includes('.') || subdomain === 'api') {
            return undefined;
        }
        return { name, apiBaseUrl: `https://api.${subdomain}${GHE_CLOUD_SUFFIX}`, isEnterprise: true };
    }

    // GitHub Enterprise Server
    return { name, apiBaseUrl: `https://${name}/api/v3`, isEnterprise: true };
}

/**
 * Reads repository contents through the GitHub REST API. An access token is only ever sent to the API origin of the parsed host.
 */
export class GitHubContentsClient {
    private readonly apiOrigin: string;

    constructor(private readonly location: GitHubSkillLocation, private readonly accessToken?: string) {
        this.apiOrigin = new URL(location.host.apiBaseUrl).origin;
    }

    async listDirectory(ref: string, path: string): Promise<unknown> {
        const url = this.contentsUrl(ref, path);
        const response = await this.request(url, 'application/vnd.github.v3+json');
        if (!response.ok) {
            throw await toApiError(response, url);
        }
        return response.json();
    }

    async downloadFile(ref: string, entry: GitHubContentEntry): Promise<Uint8Array> {
        // Anonymous github.com downloads keep using the raw download URL, which does not count against the anonymous API rate limit.
        // Everything else is downloaded from the API origin, so a token is never sent to a URL taken from the listing.
        const response = !this.accessToken && !this.location.host.isEnterprise && entry.download_url
            ? await fetch(entry.download_url, { headers: { 'User-Agent': USER_AGENT } })
            : await this.request(this.contentsUrl(ref, entry.path), 'application/vnd.github.raw');

        if (!response.ok) {
            throw new Error(`Failed to download file: ${response.status} ${response.statusText}`);
        }

        return new Uint8Array(await response.arrayBuffer());
    }

    private contentsUrl(ref: string, path: string): string {
        const encodedPath = path.split('/').filter((segment) => segment !== '').map(encodeURIComponent).join('/');
        return `${this.location.host.apiBaseUrl}/repos/${encodeURIComponent(this.location.owner)}/${encodeURIComponent(this.location.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`;
    }

    private async request(url: string, accept: string): Promise<Response> {
        let target = new URL(url);
        let authorize = !!this.accessToken;
        for (let redirects = 0; ; redirects++) {
            const headers: Record<string, string> = { 'Accept': accept, 'User-Agent': USER_AGENT };
            if (authorize) {
                headers['Authorization'] = `Bearer ${this.accessToken}`;
            }

            const response = await fetch(target.href, { headers, redirect: 'manual' });
            const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
            if (!location) {
                return response;
            }

            response.body?.cancel().catch(() => undefined);
            if (redirects >= MAX_REDIRECTS) {
                throw new Error(`GitHub API error: too many redirects for ${url}`);
            }

            target = new URL(location, target);
            if (target.protocol !== 'https:') {
                throw new Error(`GitHub API error: insecure redirect for ${url}`);
            }

            // Never forward the token to another origin.
            authorize = authorize && target.origin === this.apiOrigin;
        }
    }
}

async function toApiError(response: Response, url: string): Promise<GitHubApiError> {
    let detail = '';
    try {
        // GitHub explains SSO and OAuth app restrictions in the message.
        const body = await response.json() as { message?: unknown };
        if (typeof body?.message === 'string' && body.message && body.message !== response.statusText) {
            detail = `: ${body.message}`;
        }
    } catch {
        // The error body is optional.
    }
    return new GitHubApiError(`GitHub API error: ${response.status} ${response.statusText} for ${url}${detail}`, response.status);
}

/**
 * Signs in to the GitHub or GitHub Enterprise instance hosting the skill and returns an access token for it.
 * For GitHub Enterprise, the instance is added to the GitHub Authentication settings after the user agrees.
 */
export async function getGitHubAccessToken(host: GitHubHost): Promise<string> {
    if (!host.isEnterprise) {
        const session = await vscode.authentication.getSession(GITHUB_PROVIDER_ID, GITHUB_SCOPES, { createIfNone: true });
        return session.accessToken;
    }

    const supportsMultipleInstances = vscode.workspace.getConfiguration().inspect(ENTERPRISE_URIS_SETTING)?.defaultValue !== undefined;
    const session = supportsMultipleInstances
        ? await getGitHubEnterpriseSession(host.name)
        : await getSingleInstanceGitHubEnterpriseSession(host.name);
    return session.accessToken;
}

async function getGitHubEnterpriseSession(hostName: string): Promise<vscode.AuthenticationSession> {
    if (!getConfiguredEnterpriseHosts().includes(hostName)) {
        await confirmEnterpriseHost(hostName);
        const configuration = vscode.workspace.getConfiguration();
        const legacyUri = configuration.get<string>(ENTERPRISE_URI_SETTING);
        const globalUris = configuration.inspect<string[]>(ENTERPRISE_URIS_SETTING)?.globalValue;
        // The legacy setting is ignored once the multi-instance setting has a value, so carry it over.
        const uris = Array.isArray(globalUris) ? globalUris : legacyUri ? [legacyUri] : [];
        await updateEnterpriseSetting(ENTERPRISE_URIS_SETTING, [...uris, `https://${hostName}`]);
        if (!getConfiguredEnterpriseHosts().includes(hostName)) {
            throw new Error(vscode.l10n.t(UiStrings.SkillInstallGitHubEnterpriseNotConfigured, hostName, ENTERPRISE_URIS_SETTING));
        }
    }

    // Accounts of the multi-instance provider are labelled '{login} - {host}'. Passing the account routes the sign-in to its instance.
    const accounts = await vscode.authentication.getAccounts(GITHUB_ENTERPRISE_PROVIDER_ID);
    const account = accounts.find((candidate) => isAccountForHost(candidate.label, hostName));
    const session = account
        ? await vscode.authentication.getSession(GITHUB_ENTERPRISE_PROVIDER_ID, GITHUB_SCOPES, { createIfNone: true, account })
        : await vscode.authentication.getSession(GITHUB_ENTERPRISE_PROVIDER_ID, GITHUB_SCOPES, {
            // Skip the account picker, which would offer accounts of other instances.
            forceNewSession: { detail: vscode.l10n.t(UiStrings.SkillInstallGitHubEnterpriseSignInDetail, hostName) },
            clearSessionPreference: true,
        });

    if (!isAccountForHost(session.account.label, hostName)) {
        throw new Error(vscode.l10n.t(UiStrings.SkillInstallGitHubEnterpriseWrongAccount, session.account.label, hostName));
    }

    return session;
}

async function getSingleInstanceGitHubEnterpriseSession(hostName: string): Promise<vscode.AuthenticationSession> {
    const configuredUri = vscode.workspace.getConfiguration().get<string>(ENTERPRISE_URI_SETTING);
    if (!configuredUri) {
        await confirmEnterpriseHost(hostName);
        await updateEnterpriseSetting(ENTERPRISE_URI_SETTING, `https://${hostName}`);
        if (toEnterpriseHostName(vscode.workspace.getConfiguration().get<string>(ENTERPRISE_URI_SETTING)) !== hostName) {
            throw new Error(vscode.l10n.t(UiStrings.SkillInstallGitHubEnterpriseNotConfigured, hostName, ENTERPRISE_URI_SETTING));
        }
    } else if (toEnterpriseHostName(configuredUri) !== hostName) {
        // Never repoint an existing sign-in to the host named by an install link.
        throw new Error(vscode.l10n.t(UiStrings.SkillInstallGitHubEnterpriseHostMismatch, hostName, configuredUri));
    }

    return vscode.authentication.getSession(GITHUB_ENTERPRISE_PROVIDER_ID, GITHUB_SCOPES, { createIfNone: true });
}

/** Mirrors how the GitHub Authentication extension resolves the configured instances. */
function getConfiguredEnterpriseHosts(): string[] {
    const configuration = vscode.workspace.getConfiguration();
    const inspected = configuration.inspect<string[]>(ENTERPRISE_URIS_SETTING);
    const hasUris = inspected !== undefined && (inspected.globalValue !== undefined
        || (vscode.workspace.isTrusted && (inspected.workspaceValue !== undefined || inspected.workspaceFolderValue !== undefined)));
    const legacyUri = configuration.get<string>(ENTERPRISE_URI_SETTING);
    const values: unknown = hasUris ? configuration.get(ENTERPRISE_URIS_SETTING) : legacyUri ? [legacyUri] : [];
    return Array.isArray(values) ? values.map(toEnterpriseHostName).filter((name): name is string => !!name) : [];
}

function toEnterpriseHostName(value: unknown): string | undefined {
    try {
        const url = new URL(String(value));
        return url.pathname.replace(/\/+$/, '') === '' ? url.host.toLowerCase().replace(/\.$/, '') : undefined;
    } catch {
        return undefined;
    }
}

function isAccountForHost(label: string, hostName: string): boolean {
    const suffix = ` - ${hostName}`;
    const login = label.slice(0, -suffix.length);
    return label.toLowerCase().endsWith(suffix) && login.length > 0 && !/\s/.test(login);
}

async function confirmEnterpriseHost(hostName: string): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t(UiStrings.SkillInstallGitHubEnterpriseConfigure, hostName),
        { modal: true, detail: vscode.l10n.t(UiStrings.SkillInstallGitHubEnterpriseConfigureDetail, hostName) },
        UiStrings.SkillInstallGitHubEnterpriseConfigureButton
    );
    if (choice !== UiStrings.SkillInstallGitHubEnterpriseConfigureButton) {
        throw new Error(UiStrings.SkillInstallGitHubEnterpriseSignInCancelled);
    }
}

async function updateEnterpriseSetting(key: string, value: unknown): Promise<void> {
    let subscription: vscode.Disposable | undefined;
    let timer: NodeJS.Timeout | undefined;
    const changed = new Promise<void>((resolve) => {
        subscription = vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration(key)) {
                resolve();
            }
        });
        timer = setTimeout(resolve, _gitHubTimings.configurationChangeTimeoutMs);
    });

    try {
        await vscode.workspace.getConfiguration().update(key, value, vscode.ConfigurationTarget.Global);
        await changed;
    } finally {
        subscription?.dispose();
        clearTimeout(timer);
    }

    // The GitHub Authentication extension applies the change asynchronously after the change event.
    await new Promise((resolve) => setTimeout(resolve, _gitHubTimings.providerSettleMs));
}
