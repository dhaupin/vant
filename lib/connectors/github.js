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
        const data = await this._request(`/repos/${this.owner}/${this.repoName}/pulls/${prId}`);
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
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues?state=${state}`);
    }

    async createIssue(options) {
        const { title, body, labels, assignees } = options;
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues`, {
            method: 'POST',
            body: JSON.stringify({ title, body, labels, assignees })
        });
    }

    async closeIssue(issueNumber) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues/${issueNumber}`, {
            method: 'PATCH',
            body: JSON.stringify({ state: 'closed' })
        });
    }

    async getIssue(issueNumber) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues/${issueNumber}`);
    }

    // ========== COMMENTS ==========
    async getComments(issueNumber) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues/${issueNumber}/comments`);
    }

    async addComment(issueNumber, body) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/issues/${issueNumber}/comments`, {
            method: 'POST',
            body: JSON.stringify({ body })
        });
    }

    // ========== PULL REQUESTS ==========
    async listPRs(options = {}) {
        const state = options.state || 'open';
        return await this._request(`/repos/${this.owner}/${this.repoName}/pulls?state=${state}`);
    }

    async getPR(prNumber) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/pulls/${prNumber}`);
    }

    async mergePR(prNumber, options = {}) {
        const { method = 'merge', title, description } = options;
        return await this._request(`/repos/${this.owner}/${this.repoName}/pulls/${prNumber}/merge`, {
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
        return await this._request(`/repos/${this.owner}/${this.repoName}/actions/workflows/${workflowId}/runs`);
    }

    async triggerWorkflow(workflowId, ref = 'main') {
        return await this._request(`/repos/${this.owner}/${this.repoName}/actions/workflows/${workflowId}/dispatches`, {
            method: 'POST',
            body: JSON.stringify({ ref })
        });
    }

    // ========== CHECKS ==========
    async getCheckRuns(sha) {
        return await this._request(`/repos/${this.owner}/${this.repoName}/check-runs?ref=${sha}`);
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
        try {
            const data = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${path}`);
            if (data.encoding === 'base64') {
                const buffer = Buffer.from(data.content, 'base64');
                return buffer.toString('utf8');
            }
            return data.content;
        } catch (e) {
            if (e.message.includes('404')) return null;
            throw e;
        }
    }

    /**
     * Create or update file in repo (direct to branch without commit!)
     * Note: For fragmenter, we use this as API target, not git commits
     */
    async setFile(path, content, options = {}) {
        const { message = `Update ${path}`, branch = null, sha } = options;

        // Get existing SHA if not provided
        let commitSha = sha;
        if (!commitSha) {
            try {
                const existing = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${path}`);
                commitSha = existing.sha;
            } catch (e) {
                // File doesn't exist, that's fine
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

        return await this._request(`/repos/${this.owner}/${this.repoName}/contents/${path}`, {
            method: 'PUT',
            body: JSON.stringify(body)
        });
    }

    /**
     * Delete file from repo
     */
    async deleteFile(path, options = {}) {
        const { message = `Delete ${path}`, sha } = options;

        if (!sha) {
            const existing = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${path}`);
            return await this._request(`/repos/${this.owner}/${this.repoName}/contents/${path}`, {
                method: 'DELETE',
                body: JSON.stringify({
                    message,
                    sha: existing.sha,
                    branch: 'main'
                })
            });
        }

        return await this._request(`/repos/${this.owner}/${this.repoName}/contents/${path}`, {
            method: 'DELETE',
            body: JSON.stringify({ message, sha, branch: 'main' })
        });
    }

    /**
     * Get file SHA for updates
     */
    async getFileSha(path) {
        try {
            const data = await this._request(`/repos/${this.owner}/${this.repoName}/contents/${path}`);
            return data.sha;
        } catch (e) {
            return null;
        }
    }
}

module.exports = { GitHubProvider };