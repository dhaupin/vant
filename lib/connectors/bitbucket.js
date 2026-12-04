// (connector query truth) The workspace and slug ride the BASE of every URL
// and the PR / issue ids ride the path: both were raw. See
// lib/connectors/wire.js.
const wire = require('./wire');

class BitbucketProvider extends require("../remote").GitProvider {
    constructor(config = {}) {
        super({ ...config, type: 'bitbucket' });
        // Wave G: token behind auth() — no instance field.
        this.workspace = config.workspace || process.env.BITBUCKET_WORKSPACE;
        this.repoSlug = config.repo || process.env.BITBUCKET_REPO;
        // (connector query truth) Both ride the base of every URL: a value
        // carrying `/`, `?`, `#` or `..` could move the API root.
        if (this.workspace) wire.segment(this.workspace, 'workspace');
        if (this.repoSlug) wire.segment(this.repoSlug, 'repoSlug');
    }

    auth() {
        if (typeof this.config?.token === 'string' && this.config.token.length > 0) return this.config.token;
        return process.env.BITBUCKET_TOKEN || null;
    }

    isConfigured() {
        return !!(this.auth() && this.workspace && this.repoSlug);
    }

    async _request(endpoint, options = {}) {
        // P2 #25: through the base timeout layer (AbortController + coded
        // NETWORK_TIMEOUT) — never the bare global fetch.
        const url = `https://api.bitbucket.org/2.0/repositories/${wire.segment(this.workspace, 'workspace')}/${wire.segment(this.repoSlug, 'repoSlug')}${endpoint}`;
        return this._requestJson(url, {
            ...options,
            headers: {
                'Authorization': `Bearer ${this.auth()}`,
                'Content-Type': 'application/json',
                ...options.headers
            }
        });
    }

    async getRepoInfo() {
        return {
            owner: this.workspace,
            repo: this.repoSlug,
            url: `https://bitbucket.org/${this.workspace}/${this.repoSlug}`
        };
    }

    async listBranches() {
        const data = await this._request('/refs/branches');
        return data.values.map(b => b.name);
    }

    async currentBranch() {
        const data = await this._request('');
        return data.mainbranch.name;
    }

    async checkout(branchName, create = true) {
        this._gitRef(branchName, 'branch name');

        try {
            this._gitExec(['checkout', branchName]);
            return branchName;
        } catch (e) {
            if (create) {
                this._gitExec(['checkout', '-b', branchName]);
                return branchName;
            }
            throw e;
        }
    }

    async commit(message, options = {}) {
        if (options.all !== false) {
            this._gitExec(['add', '-A']);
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
        const { source, target = 'main', title, description } = options;

        await this.push(source);

        const data = await this._request('/pullrequests', {
            method: 'POST',
            body: JSON.stringify({
                title,
                description,
                source: { branch: { name: source } },
                destination: { branch: { name: target } }
            })
        });

        return {
            id: data.id,
            url: data.links.html.href,
            state: data.state
        };
    }

    async getPRStatus(prId) {
        const data = await this._request(`/pullrequests/${wire.number(prId, 'prId')}`);
        return {
            id: data.id,
            state: data.state,
            url: data.links.html.href,
            title: data.title
        };
    }

    async updateAvatar(_imagePath) {
        throw new (require('../error').VantError)('Bitbucket does not support avatar API. Use stego snapshot instead.', { code: (require('../error').CODES.NOT_IMPLEMENTED) });
    }

    // ========== ISSUES ==========
    async getIssues(options = {}) {
        const state = options.state || 'open';
        // (connectors body walk) a RAW `state` let a caller value carry `&`/`#`
        // into the query string and rewrite the request.
        return await this._request(`/issues?state=${encodeURIComponent(state)}`);
    }

    async createIssue(options) {
        const { title, description, kind, priority, assignee } = options;
        return await this._request(`/issues`, {
            method: 'POST',
            body: JSON.stringify({
                title,
                content: description,
                kind: kind || 'bug',
                priority: priority || 'major',
                assignee: assignee ? { uuid: assignee } : undefined
            })
        });
    }

    async closeIssue(id) {
        return await this._request(`/issues/${wire.number(id, 'id')}`, {
            method: 'PUT',
            body: JSON.stringify({ state: 'closed' })
        });
    }

    async getIssue(id) {
        return await this._request(`/issues/${wire.number(id, 'id')}`);
    }

    // ========== COMMENTS ==========
    async getComments(issueId) {
        return await this._request(`/issues/${wire.number(issueId, 'issueId')}/comments`);
    }

    async addComment(issueId, body) {
        return await this._request(`/issues/${wire.number(issueId, 'issueId')}/comments`, {
            method: 'POST',
            body: JSON.stringify({ content: body })
        });
    }

    // ========== REPO INFO ==========
    async getRepoDetails() {
        return await this._request(`/`);
    }

    async getLanguages() {
        return {}; // Bitbucket doesn't have this endpoint
    }

    async getTags() {
        return await this._request(`/refs/tags?pagelen=100`);
    }

    async getContributors() {
        return await this._request(`/commits?pagelen=100`).then(data => {
            // Dedupe by author
            const authors = new Map();
            data.values.forEach(c => {
                const a = c.author;
                if (!authors.has(a.raw)) authors.set(a.raw, { ...a, count: 0 });
                authors.get(a.raw).count++;
            });
            return Array.from(authors.values());
        });
    }

    // ========== ALIASES (for compatibility) ==========
    async listPRs(options = {}) {
        const state = options.state || 'OPEN';
        return await this._request(`/pullrequests?state=${encodeURIComponent(state)}`);
    }

    async getPR(id) {
        return await this.getPRStatus(id);
    }

    async mergePR(id, options = {}) {
        return await this._request(`/pullrequests/${wire.number(id, 'id')}/merge`, {
            method: 'POST',
            body: JSON.stringify(options)
        });
    }

    async getCheckRuns(sha) {
        // Get PRs that contain this commit
        const prs = await this.listPRs();
        return { check_runs: prs.filter(pr => pr.source?.commit === sha || pr.destination?.commit === sha) };
    }

    async getWorkflows() {
        // Bitbucket doesn't have workflows
        return { workflows: [] };
    }

    async getWorkflowRuns(_workflowId) {
        return { runs: [] };
    }

    async triggerWorkflow(_workflowId, _ref) {
        throw new (require('../error').VantError)('Bitbucket does not support workflow triggering.', { code: (require('../error').CODES.NOT_IMPLEMENTED) });
    }

    // ========== STATUS ==========
    async getStatus() {
        const details = await this.getRepoDetails();
        const branches = await this.listBranches();
        const prs = await this.listPRs();
        return {
            owner: this.workspace,
            repo: this.repoSlug,
            defaultBranch: details.mainbranch?.name,
            branches: branches.length,
            openPRs: prs.values?.length || 0,
            private: details.is_private,
            updated: details.updated_on
        };
    }
}

module.exports = { BitbucketProvider };