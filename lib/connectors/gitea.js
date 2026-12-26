// (connector query truth) Path segments and query values are metered - see
// lib/connectors/wire.js. `a058e0c1` encoded gitea's `state` and `ref`; the
// path segments (file paths, shas, issue numbers) were still raw.
const wire = require('./wire');
const errors = require('../error');

// Detect repo from git remote URL
function detectRepoFromRemote() {
    try {
        const { execSync } = require('child_process');
        const remoteUrl = execSync('git remote get-url origin', { encoding: 'utf8' }).trim();
        // Remove .git suffix and git@ prefix
        const cleanUrl = remoteUrl.replace(/\.git$/, '')
            // SCP-style SSH remote (git@host:owner/repo): the ':' after the
            // host is a path separator - swapping only the 'git@' prefix
            // left 'host:owner' glued together as the owner segment.
            .replace(/^git@([^:/]+):/, 'https://$1/')
            .replace(/^git@/, 'https://');
        // Parse owner/repo from end of URL (works for Gitea/Forgejo custom installs)
        const parts = cleanUrl.split('/');
        const last = parts[parts.length - 1];
        const owner = parts[parts.length - 2];
        if (owner && last && owner !== 'https:') return owner + '/' + last;
    } catch (e) { /* probe: no git binary, no origin remote, or an unparseable URL simply means "repo unknown"; the caller falls back to config/env */ }
    return null;
}

// ========== REMOTE CORPUS (round 44) ==========
// sync.verifyProvider() can only DIGEST-verify a provider that can read its
// remote corpus back; reachability alone let an empty or unrelated repo answer
// `verified:true` (round 43 fixed the sync side and left this capability
// missing on the real connectors). A corpus over these caps is refused by name
// rather than truncated, because a partial corpus compared byte-for-byte
// reports every file it never read as drift.
const CORPUS_DEFAULTS = { maxFiles: 400, maxBytes: 2 * 1024 * 1024, maxFileBytes: 512 * 1024 };
const CORPUS_FILE = /\.(md|json)$/i;

function _corpusError(message) {
    const errors = require('../error');
    return new errors.VantError(message, { code: errors.CODES.CONFIG_INVALID, retryable: false });
}

function _corpusCaps(options, config) {
    const given = Object.assign({}, (config && config.corpusCaps) || {}, (options && options.corpusCaps) || {});
    const out = {};
    for (const key of Object.keys(CORPUS_DEFAULTS)) {
        const value = Number(Object.prototype.hasOwnProperty.call(given, key) ? given[key] : options && options[key]);
        out[key] = Number.isFinite(value) && value > 0 ? Math.floor(value) : CORPUS_DEFAULTS[key];
    }
    return out;
}

function _corpusBrainName(options, config) {
    const named = (options && options.brain) || (config && config.brain);
    if (typeof named === 'string' && named.trim()) return named.trim();
    try {
        const current = require('../brain').getCurrentBrain();
        if (typeof current === 'string' && current.trim()) return current.trim();
    } catch (e) { /* an embedder without a brain module cannot scope a corpus: refused by name below */ }
    return null;
}

class GiteaProvider extends require("../remote").GitProvider {
    constructor(config = {}) {
        super({ ...config, type: 'gitea' });
        // Wave G: token behind auth() — no instance field.
        this.url = config.url || process.env.GITEA_URL || 'https://gitea.com';
        this.repo = config.repo || process.env.GITEA_REPO || detectRepoFromRemote();
        this.owner = '';
        this.repoName = '';

        if (this.repo) {
            const parts = this.repo.split('/');
            this.owner = parts[0];
            this.repoName = parts[1];
        }
        // (connector query truth) Both ride the base of every API URL and both
        // come from config / env / the git remote; a `..` or `?` in either
        // moved the API root.
        if (this.repo && this.repo.split('/').length > 2) {
            throw new errors.VantError('Gitea repo must be "owner/name" (got ' + String(this.repo).slice(0, 80) + ')', { code: errors.CODES.CONFIG_INVALID });
        }
        // Store the ENCODED segments: validating and discarding the return left
        // raw `?`/`#` values in the base path of every endpoint (query injection).
        if (this.owner) this.owner = wire.segment(this.owner, 'owner');
        if (this.repoName) this.repoName = wire.segment(this.repoName, 'repoName');
    }

    auth() {
        if (typeof this.config?.token === 'string' && this.config.token.length > 0) return this.config.token;
        return process.env.GITEA_TOKEN || null;
    }

    isConfigured() {
        return !!(this.auth() && this.owner && this.repoName);
    }

    async _request(endpoint, options = {}) {
        // P2 #25: through the base timeout layer (AbortController + coded
        // NETWORK_TIMEOUT) — never the bare global fetch.
        const url = `${this.url}/api/v1${endpoint}`;
        return this._requestJson(url, {
            ...options,
            headers: {
                'Authorization': `token ${this.auth()}`,
                'Content-Type': 'application/json',
                ...options.headers
            }
        });
    }

    async getRepoInfo() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}`);
        return {
            owner: data.owner.login,
            repo: data.name,
            description: data.description || '',
            url: data.html_url,
            defaultBranch: data.default_branch,
            private: data.private,
            forked: data.fork,
            stars: data.stars_count,
            forks: data.forks_count,
            openIssues: data.open_issues_count,
            language: data.language
        };
    }

    async getBranches() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/branches`);
        return data.map(b => ({
            name: b.name,
            commit: b.commit.sha
        }));
    }

    async getBranch(branch) {
        // A branch name legitimately carries `/` (feature/x): multi-segment,
        // traversal refused.
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/branches/${wire.segments(branch, 'branch')}`);
        return {
            name: data.name,
            commit: data.commit.sha,
            protected: data.protected
        };
    }

    /** Delete a remote branch through the branches API (204 = gone). */
    async deleteBranch(branch) {
        const branchName = this._gitRef(branch, 'branch name');
        const ref = wire.segments(branchName, 'branch');
        await this._request(`/repos/${this.owner}/${this.repoName}/branches/${ref}`, {
            method: 'DELETE'
        });
        return branchName;
    }

    async getCommits(options = {}) {
        const params = new URLSearchParams({
            sha: options.sha || '',
            path: options.path || '',
            limit: options.limit || 30
        });
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/commits?${params}`);
        return data.map(c => ({
            sha: c.commit.sha,
            message: c.commit.message,
            author: c.commit.author.login,
            date: c.commit.date
        }));
    }

    async getCommit(sha) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/git/commits/${wire.segments(sha, 'sha')}`);
        return {
            sha: data.sha,
            message: data.message,
            author: data.author.name,
            date: data.timestamp
        };
    }

    async getTree(sha = 'HEAD', recursive = false) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/git/trees/${wire.segments(sha, 'sha')}?recursive=${recursive ? 1 : 0}`);
        const body = wire.jsonBody(data, 'Gitea tree');
        if (!Array.isArray(body.tree) || body.tree.some(t => !t || typeof t !== 'object')) {
            throw new errors.VantError('Gitea tree answer had no valid tree rows', { code: errors.CODES.API_RESPONSE_ERROR });
        }
        return body.tree.map(t => ({
            path: t.path,
            type: t.type,
            sha: t.sha
        }));
    }

    async getBlob(sha) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/git/blobs/${wire.segments(sha, 'sha')}`);
        const body = wire.jsonBody(data, 'Gitea blob');
        if (typeof body.content !== 'string') {
            throw new errors.VantError('Gitea blob answer had no string content', { code: errors.CODES.API_RESPONSE_ERROR });
        }
        return {
            sha: body.sha,
            content: Buffer.from(body.content, 'base64').toString('utf8'),
            encoding: body.encoding
        };
    }

    async getFileContent(path, ref = 'HEAD') {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${wire.segments(path, 'path')}?ref=${encodeURIComponent(ref)}`);
        const body = wire.jsonBody(data, 'Gitea contents');
        if (typeof body.content !== 'string') {
            throw new errors.VantError('Gitea contents answer had no string content', { code: errors.CODES.API_RESPONSE_ERROR });
        }
        return Buffer.from(body.content, 'base64').toString('utf8');
    }

    // ========== REMOTE CORPUS ==========
    /**
     * Read THIS brain's corpus back from the remote, keyed the way
     * `brain.loadCorpus()` keys it (a path relative to the brain directory, so
     * `identity.md` / `lessons/x.md`), which is what sync's diff compares. The
     * private root is scanned first so a private file wins over a public one of
     * the same id, matching the local corpus precedence.
     *
     * @param {object} [options] - { brain, root, maxFiles, maxBytes, maxFileBytes }
     * @returns {Promise<Array<{id:string, content:string, source:'public'|'private', path:string}>>}
     */
    async getRemoteCorpus(options = {}) {
        const config = this.config || {};
        const brainName = _corpusBrainName(options, config);
        if (!brainName) {
            throw _corpusError('cannot read a remote corpus without a brain name (pass { brain } or run inside a brain)');
        }
        wire.segment(brainName, 'brain');
        const root = String(options.root || config.corpusRoot || 'models').replace(/^\/+|\/+$/g, '');
        const caps = _corpusCaps(options, config);
        const tree = await this.getTree('HEAD', true);
        const prefixes = [
            root + '/private/' + brainName + '/',
            root + '/public/' + brainName + '/'
        ];
        const corpus = new Map();
        let bytes = 0;
        for (const prefix of prefixes) {
            const entries = tree
                .filter(e => e && e.type === 'blob' && typeof e.path === 'string' && e.path.startsWith(prefix))
                .filter(e => CORPUS_FILE.test(e.path) && !e.path.slice(prefix.length).split('/').pop().startsWith('.'))
                .sort((a, b) => a.path.localeCompare(b.path));
            for (const entry of entries) {
                const id = entry.path.slice(prefix.length);
                if (!id || corpus.has(id)) continue; // private scanned first: it wins
                if (!entry.sha) throw _corpusError('tree entry has no blob sha: ' + entry.path);
                if (corpus.size >= caps.maxFiles) {
                    throw _corpusError('remote corpus exceeds ' + caps.maxFiles + ' files; refusing a partial read that would read as drift');
                }
                const blob = await this.getBlob(entry.sha);
                const content = String(blob && blob.content != null ? blob.content : '');
                const size = Buffer.byteLength(content, 'utf8');
                if (size > caps.maxFileBytes) {
                    throw _corpusError('remote file ' + id + ' is ' + size + ' bytes (cap ' + caps.maxFileBytes + '); refusing a partial corpus');
                }
                if (bytes + size > caps.maxBytes) {
                    throw _corpusError('remote corpus exceeds ' + caps.maxBytes + ' bytes; refusing a partial corpus');
                }
                bytes += size;
                corpus.set(id, {
                    id,
                    content,
                    source: prefix.indexOf('/private/') !== -1 ? 'private' : 'public',
                    path: entry.path
                });
            }
        }
        return Array.from(corpus.values()).sort((a, b) => a.id.localeCompare(b.id));
    }

    async createFile(path, content, message, branch = 'main') {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${wire.segments(path, 'path')}`, {
            method: 'POST',
            body: JSON.stringify({
                content: Buffer.from(content).toString('base64'),
                message: message,
                branch: branch
            })
        });
        return { sha: data.commit.sha, url: data.content.html_url };
    }

    async updateFile(path, content, message, sha, branch = 'main') {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${wire.segments(path, 'path')}`, {
            method: 'PUT',
            body: JSON.stringify({
                content: Buffer.from(content).toString('base64'),
                message: message,
                sha: sha,
                branch: branch
            })
        });
        return { sha: data.commit.sha, url: data.content.html_url };
    }

    async deleteFile(path, message, sha, branch = 'main') {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${wire.segments(path, 'path')}`, {
            method: 'DELETE',
            body: JSON.stringify({
                message: message,
                sha: sha,
                branch: branch
            })
        });
        return { sha: data.commit.sha };
    }

    async getPullRequests(options = {}) {
        // (connectors body walk) `state` rode the query string RAW: a value with
        // `&`/`#` rewrote the request (an injected param, or a fragment that
        // truncates the path). Metered, like every other caller value.
        const params = options.state ? `?state=${encodeURIComponent(options.state)}` : '';
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/pulls${params}`);
        return data.map(pr => ({
            number: pr.number,
            title: pr.title,
            state: pr.state,
            body: pr.body,
            user: pr.user.login,
            created: pr.created_at,
            updated: pr.updated_at,
            closed: pr.closed_at,
            merged: pr.merged_at,
            url: pr.html_url,
            base: pr.base.ref,
            head: pr.head.ref
        }));
    }

    async getPullRequest(number) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/pulls/${wire.number(number, 'number')}`);
        return {
            number: data.number,
            title: data.title,
            state: data.state,
            body: data.body,
            user: data.user.login,
            created: data.created_at,
            updated: data.updated_at,
            closed: data.closed_at,
            merged: data.merged_at,
            url: data.html_url,
            base: data.base.ref,
            head: data.head.ref,
            baseSha: data.base.sha,
            headSha: data.head.sha
        };
    }

    async createPullRequest(title, body, head, base = 'main') {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/pulls`, {
            method: 'POST',
            body: JSON.stringify({
                title: title,
                body: body,
                head: head,
                base: base
            })
        });
        return {
            number: data.number,
            url: data.html_url
        };
    }

    async updatePullRequest(number, title, body, state) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/pulls/${wire.number(number, 'number')}`, {
            method: 'PATCH',
            body: JSON.stringify({
                title: title,
                body: body,
                state: state
            })
        });
        return { number: data.number, state: data.state, url: data.html_url };
    }

    async mergePullRequest(number, title, method = 'merge') {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/pulls/${wire.number(number, 'number')}/merge`, {
            method: 'POST',
            body: JSON.stringify({
                title: title,
                merge_method: method
            })
        });
        return { sha: data.sha, merged: data.merged };
    }

    async getIssues(options = {}) {
        const params = new URLSearchParams();
        if (options.state) params.append('state', options.state);
        if (options.labels) params.append('labels', options.labels);
        const q = params.toString() ? `?${params}` : '';
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/issues${q}`);
        return data.map(issue => ({
            number: issue.number,
            title: issue.title,
            state: issue.state,
            body: issue.body,
            user: issue.user.login,
            labels: issue.labels.map(l => l.name),
            created: issue.created_at,
            updated: issue.updated_at,
            closed: issue.closed_at,
            url: issue.html_url
        }));
    }

    async getIssue(number) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/issues/${wire.number(number, 'number')}`);
        return {
            number: data.number,
            title: data.title,
            state: data.state,
            body: data.body,
            user: data.user.login,
            labels: data.labels.map(l => l.name),
            created: data.created_at,
            updated: data.updated_at,
            closed: data.closed_at,
            url: data.html_url
        };
    }

    async createIssue(title, body, labels = []) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/issues`, {
            method: 'POST',
            body: JSON.stringify({
                title: title,
                body: body,
                labels: labels
            })
        });
        return { number: data.number, url: data.html_url };
    }

    async updateIssue(number, title, body, state) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/issues/${wire.number(number, 'number')}`, {
            method: 'PATCH',
            body: JSON.stringify({
                title: title,
                body: body,
                state: state
            })
        });
        return { number: data.number, state: data.state, url: data.html_url };
    }

    async getIssueComments(number) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/issues/${wire.number(number, 'number')}/comments`);
        return data.map(c => ({
            id: c.id,
            body: c.body,
            user: c.user.login,
            created: c.created_at,
            updated: c.updated_at
        }));
    }

    async createIssueComment(number, body) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/issues/${wire.number(number, 'number')}/comments`, {
            method: 'POST',
            body: JSON.stringify({ body: body })
        });
        return { id: data.id, url: data.html_url };
    }

    async getLabels() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/labels`);
        return data.map(l => ({
            id: l.id,
            name: l.name,
            color: l.color,
            description: l.description
        }));
    }

    async createLabel(name, color, description = '') {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/labels`, {
            method: 'POST',
            body: JSON.stringify({
                name: name,
                color: color,
                description: description
            })
        });
        return { id: data.id, name: data.name };
    }

    async getReleases() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/releases`);
        return data.map(r => ({
            id: r.id,
            tag: r.tag_name,
            name: r.name,
            body: r.body,
            draft: r.draft,
            prerelease: r.prerelease,
            created: r.created_at,
            published: r.published_at,
            url: r.html_url
        }));
    }

    async getRelease(tag) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/releases/tags/${encodeURIComponent(tag)}`);
        return {
            id: data.id,
            tag: data.tag_name,
            name: data.name,
            body: data.body,
            draft: data.draft,
            prerelease: data.prerelease,
            created: data.created_at,
            published: data.published_at,
            url: data.html_url
        };
    }

    async createRelease(tag, name, body, draft = false, prerelease = false, target = 'main') {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/releases`, {
            method: 'POST',
            body: JSON.stringify({
                tag_name: tag,
                name: name,
                body: body,
                draft: draft,
                prerelease: prerelease,
                target_commitish: target
            })
        });
        return { id: data.id, url: data.html_url };
    }

    async getTags() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/tags`);
        return data.map(t => ({
            name: t.name,
            sha: t.commit.sha,
            zipball: t.zipball_url,
            tarball: t.tarball_url
        }));
    }

    async getReadme(branch = 'main') {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/readme?ref=${encodeURIComponent(branch)}`);
        return Buffer.from(data.content, 'base64').toString('utf8');
    }

    async getLanguages() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/languages`);
        return Object.entries(data).reduce((acc, [lang, bytes]) => {
            acc[lang] = bytes;
            return acc;
        }, {});
    }

    async getContributors() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/contributors`);
        return data.map(c => ({
            login: c.login,
            contributions: c.contributions
        }));
    }

    async getStargazers() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/stargazers`);
        return data.map(s => ({
            login: s.login,
            date: s.starred_at
        }));
    }

    async getWatchers() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/subscribers`);
        return data.map(s => ({
            login: s.login
        }));
    }

    async getHooks() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/hooks`);
        return data.map(h => ({
            id: h.id,
            type: h.type,
            active: h.active,
            events: h.events
        }));
    }

    async createHook(config, events = ['push'], active = true) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/hooks`, {
            method: 'POST',
            body: JSON.stringify({
                type: 'web',
                config: config,
                events: events,
                active: active
            })
        });
        return { id: data.id, url: data.config.url };
    }

    async deleteHook(id) {
        await this._request(`/repos/${this.owner}/${this.repoName}/hooks/${wire.number(id, 'id')}`, {
            method: 'DELETE'
        });
        return { deleted: true };
    }

    async getDeployKeys() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/keys`);
        return data.map(k => ({
            id: k.id,
            title: k.title,
            key: k.key,
            verified: k.verified
        }));
    }

    async addDeployKey(title, key, readOnly = false) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/keys`, {
            method: 'POST',
            body: JSON.stringify({
                title: title,
                key: key,
                read_only: readOnly
            })
        });
        return { id: data.id };
    }
}

module.exports = { GiteaProvider, detectRepoFromRemote };