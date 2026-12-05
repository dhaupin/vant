// (connector query truth) Every caller value that rides a PATH segment or a
// QUERY value is metered here. See lib/connectors/wire.js for the law: an
// encoded `..` is still `..`, and a raw `?` truncates the path.
const wire = require('./wire');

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
        // Parse owner/repo from end of URL
        const parts = cleanUrl.split('/');
        const last = parts[parts.length - 1];
        const owner = parts[parts.length - 2];
        if (owner && last && owner !== 'https:') return owner + '/' + last;
    } catch (e) { /* probe: no git binary, no origin remote, or an unparseable URL simply means "repo unknown"; the caller falls back to config/env */ }
    return null;
}
/**
 * (round-22) A LOOKUP FAILURE IS NOT AN ABSENCE.
 *
 * Every file lookup below asks "is this file there?". The transport attaches a
 * TYPED `err.status` (lib/remote.js `_requestJson`), so 404 means absent and
 * everything else means the lookup FAILED. Two sites (`getFileSha`, and
 * `setFile`'s SHA pre-fetch) caught every error and answered null, so a 500, a
 * 401/403, a rate-limit or a network blip was read as "the file is new" - and
 * the PUT then landed without its sha (a blind create/overwrite) or reported
 * "no sha" for an error the caller needed to see. Only an anchored `HTTP 404`
 * message is trusted when no numeric status exists, so an incidental "404"
 * later in the text (a 403 whose path says `file-404.md`) cannot decide it.
 */
function _isNotFound(e) {
    const status = Number(e && (e.status || e.statusCode));
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status === 404;
    return /^HTTP 404\b/.test(String((e && e.message) || '').trim());
}

class GitHubProvider extends require("../remote").GitProvider {
    constructor(config = {}) {
        super({ ...config, type: 'github' });
        // Wave G: the token lives behind auth() (the one credential door).
        // No this.token — redaction by construction. Provider-specific env
        // is honored by overriding auth()'s fallback chain here.
        this.repo = config.repo || process.env.GITHUB_REPO || detectRepoFromRemote();
        this.owner = '';
        this.repoName = '';

        if (this.repo) {
            const parts = this.repo.split('/');
            this.owner = parts[0];
            this.repoName = parts[1];
        }
        // (connector query truth) `owner` and `repoName` ride the base of
        // every API URL, and both come from config / env / the git remote: a
        // `..`, `?` or extra segment moved the API root. A repo is exactly
        // `owner/name`, so a deeper value is refused rather than truncated.
        if (this.owner) wire.segment(this.owner, 'owner');
        if (this.repoName) wire.segment(this.repoName, 'repoName');
        if (this.repo && this.repo.split('/').length > 2) {
            throw new (require('../error').VantError)('GitHub repo must be "owner/name" (got ' + String(this.repo).slice(0, 80) + ')', { code: (require('../error').CODES).CONFIG_INVALID });
        }
    }

    auth() {
        if (typeof this.config?.token === 'string' && this.config.token.length > 0) return this.config.token;
        const envToken = process.env.GITHUB_TOKEN || process.env.VANT_GITHUB_TOKEN || null;
        if (envToken) return envToken;
        try {
            const t = require('../config').githubToken();
            return typeof t === 'string' && t.length > 0 ? t : null;
        } catch (e) { return null; }
    }

    isConfigured() {
        return !!(this.auth() && this.owner && this.repoName);
    }

    async _request(endpoint, options = {}) {
        // P2 #25: through the base timeout layer (AbortController + coded
        // NETWORK_TIMEOUT) — never the bare global fetch.
        const url = `https://api.github.com${endpoint}`;
        return this._requestJson(url, {
            ...options,
            headers: {
                'Authorization': `Bearer ${this.auth()}`,
                'Accept': 'application/vnd.github.v3+json',
                'Content-Type': 'application/json',
                ...options.headers
            }
        });
    }

    async getRepoInfo() {
        return {
            owner: this.owner,
            repo: this.repoName,
            url: `https://github.com/${this.owner}/${this.repoName}`
        };
    }

    async listBranches() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/branches`);
        return data.map(b => b.name);
    }

    async currentBranch() {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}`);
        return data.default_branch;
    }

    async checkout(branchName, create = true) {
        // Uses git CLI via the safe argv-array executor (no shell)
        this._gitRef(branchName, 'branch name');

        try {
            this._gitExec(['checkout', branchName]);
            return branchName;
        } catch (e) {
            if (create && e.message.includes('did not match')) {
                this._gitExec(['checkout', '-b', branchName]);
                return branchName;
            }
            throw e;
        }
    }

    async commit(message, options = {}) {
        if (options.all !== false) {
            this._gitExec(['add', '-A']);
        } else if (options.files?.length) {
            this._gitExec(['add', '--', ...options.files]);
        }

        this._gitExec(['commit', '-m', String(message)]);
        return true;
    }

    async push(branch = null) {
        const branchName = this._gitRef(branch || await this.currentBranch(), 'branch name');
        this._gitExec(['push', '-u', 'origin', branchName]);
        return branchName;
    }

    async pull(branch = null) {
        const branchName = this._gitRef(branch || await this.currentBranch(), 'branch name');
        this._gitExec(['pull', 'origin', branchName]);
        return branchName;
    }

    async createPR(options) {
        const { source, target = 'main', title, body } = options;

        // First push the branch
        await this.push(source);

        // Create PR via API
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/pulls`, {
            method: 'POST',
            body: JSON.stringify({
                title,
                body,
                head: source,
                base: target
            })
        });

        return {
            id: data.number,
            url: data.html_url,
            state: data.state
        };
    }

    async getPRStatus(prId) {
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/pulls/${wire.number(prId, 'prId')}`);
        return {
            id: data.number,
            state: data.state,
            url: data.html_url,
            title: data.title,
            body: data.body
        };
    }

    async updateAvatar(_imagePath) {
        // GitHub doesn't support profile picture API - use stego snapshot instead
        throw new (require('../error').VantError)('GitHub does not support profile picture API. Use stego snapshot instead.', { code: (require('../error').CODES.NOT_IMPLEMENTED) });
    }

    // ========== ISSUES ==========
    async getIssues(options = {}) {
        const state = options.state || 'open';
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues?state=${wire.query(state, 'state')}`);
    }

    async createIssue(options) {
        const { title, body, labels, assignees } = options;
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues`, {
            method: 'POST',
            body: JSON.stringify({ title, body, labels, assignees })
        });
    }

    async closeIssue(issueNumber) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues/${wire.number(issueNumber, 'issueNumber')}`, {
            method: 'PATCH',
            body: JSON.stringify({ state: 'closed' })
        });
    }

    async getIssue(issueNumber) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues/${wire.number(issueNumber, 'issueNumber')}`);
    }

    // ========== COMMENTS ==========
    async getComments(issueNumber) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues/${wire.number(issueNumber, 'issueNumber')}/comments`);
    }

    async addComment(issueNumber, body) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues/${wire.number(issueNumber, 'issueNumber')}/comments`, {
            method: 'POST',
            body: JSON.stringify({ body })
        });
    }

    // ========== PULL REQUESTS ==========
    async listPRs(options = {}) {
        const state = options.state || 'open';
        return await this._request(`/repos/${this.owner}/${this.repoName}/pulls?state=${wire.query(state, 'state')}`);
    }

    async getPR(prNumber) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/pulls/${wire.number(prNumber, 'prNumber')}`);
    }

    async mergePR(prNumber, options = {}) {
        const { method = 'merge', title, description } = options;
        return await this._request(`/repos/${this.owner}/${this.repoName}/pulls/${wire.number(prNumber, 'prNumber')}/merge`, {
            method: 'PUT',
            body: JSON.stringify({ merge_method: method, title, description })
        });
    }

    // ========== REPO INFO ==========
    async getRepoDetails() {
        return await this._request(`/repos/${this.owner}/${this.repoName}`);
    }

    async getLanguages() {
        return await this._request(`/repos/${this.owner}/${this.repoName}/languages`);
    }

    async getTags() {
        return await this._request(`/repos/${this.owner}/${this.repoName}/tags`);
    }

    async getContributors() {
        return await this._request(`/repos/${this.owner}/${this.repoName}/contributors`);
    }

    // ========== WORKFLOWS ==========
    async getWorkflows() {
        return await this._request(`/repos/${this.owner}/${this.repoName}/actions/workflows`);
    }

    async getWorkflowRuns(workflowId) {
        // A workflow id is either a number or a FILENAME (`ci.yml`), so this is
        // a single segment, not a number.
        return await this._request(`/repos/${this.owner}/${this.repoName}/actions/workflows/${wire.segment(workflowId, 'workflowId')}/runs`);
    }

    async triggerWorkflow(workflowId, ref = 'main') {
        return await this._request(`/repos/${this.owner}/${this.repoName}/actions/workflows/${wire.segment(workflowId, 'workflowId')}/dispatches`, {
            method: 'POST',
            body: JSON.stringify({ ref })
        });
    }

    // ========== CHECKS ==========
    async getCheckRuns(sha) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/check-runs?ref=${wire.query(sha, 'sha')}`);
    }

    // ========== STATUS ==========
    async getStatus() {
        const [repo, branches, prs] = await Promise.all([
            this.getRepoDetails(),
            this.listBranches(),
            this.listPRs()
        ]);
        return {
            owner: this.owner,
            repo: this.repoName,
            defaultBranch: repo.default_branch,
            branches: branches.length,
            openPRs: prs.length,
            private: repo.private,
            updated: repo.updated_at
        };
    }

    // ========== RAW FILE OPERATIONS ==========
    /**
     * Read raw file content from repo
     */
    async getFile(path) {
        const rel = wire.segments(path, 'path');
        try {
            const data = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${rel}`);
            if (data.encoding === 'base64') {
                const buffer = Buffer.from(data.content, 'base64');
                return buffer.toString('utf8');
            }
            return data.content;
        } catch (e) {
            // (round-21) Classify by the TYPED status the transport attaches
            // (`err.status`, set by lib/remote.js `_requestJson`), never by a
            // substring of the message. `e.message.includes('404')` treated ANY
            // failure whose text mentioned 404 as "the file does not exist" -
            // a 500 whose body or path contains it, or a blocked URL ending in
            // 404 - and handed the caller null for a real error. The transport
            // comment names this exact anti-pattern.
            // (round-22) the same classifier now serves getFileSha and
            // setFile's SHA pre-fetch, which swallowed EVERY error instead.
            if (_isNotFound(e)) return null;
            throw e;
        }
    }

    /**
     * Create or update file in repo (direct to branch without commit!)
     * Note: For fragmenter, we use this as API target, not git commits
     */
    async setFile(path, content, options = {}) {
        const rel = wire.segments(path, 'path');
        const { message = `Update ${path}`, branch = null, sha } = options;

        // Get existing SHA if not provided
        let commitSha = sha;
        if (!commitSha) {
            try {
                const existing = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${rel}`);
                commitSha = existing.sha;
            } catch (e) {
                // (round-22) ONLY a 404 means "the file is new". This used to
                // swallow every error, so a 500/401/rate-limit during the
                // lookup read as "new file" and the PUT below went out with no
                // sha - a blind create, or an overwrite that skipped the
                // sha-guarded update path entirely.
                if (!_isNotFound(e)) throw e;
            }
        }

        const body = {
            message,
            content: Buffer.from(content, 'utf8').toString('base64'),
            branch: branch || 'main'
        };

        if (commitSha) {
            body.sha = commitSha;
        }

        return await this._request(`/repos/${this.owner}/${this.repoName}/contents/${rel}`, {
            method: 'PUT',
            body: JSON.stringify(body)
        });
    }

    /**
     * Delete file from repo
     */
    async deleteFile(path, options = {}) {
        const rel = wire.segments(path, 'path');
        const { message = `Delete ${path}`, sha } = options;

        if (!sha) {
            const existing = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${rel}`);
            return await this._request(`/repos/${this.owner}/${this.repoName}/contents/${rel}`, {
                method: 'DELETE',
                body: JSON.stringify({
                    message,
                    sha: existing.sha,
                    branch: 'main'
                })
            });
        }

        return await this._request(`/repos/${this.owner}/${this.repoName}/contents/${rel}`, {
            method: 'DELETE',
            body: JSON.stringify({ message, sha, branch: 'main' })
        });
    }

    /**
     * Get file SHA for updates
     */
    async getFileSha(path) {
        const rel = wire.segments(path, 'path');
        try {
            const data = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${rel}`);
            return data.sha;
        } catch (e) {
            // (round-22) An error is not an absent sha. Only a 404 answers null;
            // anything else propagates so a caller can tell "no such file"
            // from "the lookup failed" (which used to read as "create a new
            // file" and lose the sha-guarded update path).
            if (_isNotFound(e)) return null;
            throw e;
        }
    }
}

module.exports = { GitHubProvider };