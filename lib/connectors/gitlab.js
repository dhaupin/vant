// (connector query truth) `a058e0c1` encoded gitlab's `state`; the issue / MR /
// pipeline ids still rode the path raw. See lib/connectors/wire.js.
const wire = require('./wire');

// Detect repo from git remote URL
function detectRepoFromRemote() {
    try {
        const { execSync } = require('child_process');
        const remoteUrl = execSync('git remote get-url origin', { encoding: 'utf8' }).trim();
        // Handle git@ URLs
        const cleanUrl = remoteUrl.replace(/\.git$/, '')
            // SCP-style SSH remote (git@host:owner/repo): the ':' after the
            // host is a path separator - swapping only the 'git@' prefix
            // left 'host:owner' glued together as the owner segment.
            .replace(/^git@([^:/]+):/, 'https://$1/')
            .replace(/^git@/, 'https://');
        // Parse from gitlab.com/owner/repo or custom/owner/repo
        const match = cleanUrl.match(/gitlab[^/]+\/([^\/]+)\/([^\/]+)$/);
        if (match) return match[1] + '/' + match[2];
    } catch (e) { /* probe: no git binary, no origin remote, or an unparseable URL simply means "repo unknown"; the caller falls back to config/env */ }
    return null;
}
class GitLabProvider extends require("../remote").GitProvider {
    constructor(config = {}) {
        super({ ...config, type: 'gitlab' });
        // Wave G: token behind auth() — no instance field.
        this.url = config.url || process.env.GITLAB_URL || 'https://gitlab.com';
        this.repo = config.repo || process.env.GITLAB_REPO || detectRepoFromRemote();
        // (connector query truth) The repo rides the base of every URL, so a
        // config value carrying `?`, `#` or a traversal element moved it. A
        // GitLab project is a NAMESPACED path (group/sub/project), so it is
        // validated as a relative path rather than a single segment.
        if (this.repo) wire.segments(this.repo, 'repo');
        this.projectId = encodeURIComponent(this.repo);
    }

    auth() {
        if (typeof this.config?.token === 'string' && this.config.token.length > 0) return this.config.token;
        return process.env.GITLAB_TOKEN || null;
    }

    isConfigured() {
        return !!(this.auth() && this.repo);
    }

    async _request(endpoint, options = {}) {
        // P2 #25: through the base timeout layer (AbortController + coded
        // NETWORK_TIMEOUT) — never the bare global fetch.
        const url = `${this.url}/api/v4${endpoint}`;
        return this._requestJson(url, {
            ...options,
            headers: {
                'PRIVATE-TOKEN': this.auth(),
                'Content-Type': 'application/json',
                ...options.headers
            }
        });
    }

    async getRepoInfo() {
        const data = await this._request(`/projects/${this.projectId}`);
        return {
            owner: data.namespace.name,
            repo: data.name,
            url: data.web_url
        };
    }

    async listBranches() {
        const data = await this._request(`/projects/${this.projectId}/repository/branches`);
        return data.map(b => b.name);
    }

    async currentBranch() {
        const data = await this._request(`/projects/${this.projectId}`);
        return data.default_branch;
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

    async createMR(options) {
        const { source, target = 'main', title, description } = options;

        await this.push(source);

        const data = await this._request(`/projects/${this.projectId}/merge_requests`, {
            method: 'POST',
            body: JSON.stringify({
                source_branch: source,
                target_branch: target,
                title,
                description
            })
        });

        return {
            id: data.id,
            iid: data.iid,
            url: data.web_url,
            state: data.state
        };
    }

    async getPRStatus(mrId) {
        const data = await this._request(`/projects/${this.projectId}/merge_requests/${wire.number(mrId, 'mrId')}`);
        return {
            id: data.id,
            iid: data.iid,
            state: data.state,
            url: data.web_url,
            title: data.title
        };
    }

    // Alias for createPR (GitLab calls them merge requests)
    async createPR(options) {
        return this.createMR(options);
    }

    async updateAvatar(_imagePath) {
        // GitLab doesn't support avatar API - use stego snapshot instead
        throw new (require('../error').VantError)('GitLab does not support avatar API. Use stego snapshot instead.', { code: (require('../error').CODES.NOT_IMPLEMENTED) });
    }

    // ========== ISSUES ==========
    async getIssues(options = {}) {
        const state = options.state || 'opened';
        // (connectors body walk) a RAW `state` let a caller value carry `&`/`#`
        // into the query string and rewrite the request.
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/issues?state=${encodeURIComponent(state)}`);
    }

    async createIssue(options) {
        const { title, description, labels, assignee_ids } = options;
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/issues`, {
            method: 'POST',
            body: JSON.stringify({ title, description, labels, assignee_ids })
        });
    }

    async closeIssue(issueIid) {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/issues/${wire.number(issueIid, 'issueIid')}`, {
            method: 'PUT',
            body: JSON.stringify({ state_event: 'close' })
        });
    }

    async getIssue(issueIid) {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/issues/${wire.number(issueIid, 'issueIid')}`);
    }

    // ========== COMMENTS ==========
    async getComments(issueIid) {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/issues/${wire.number(issueIid, 'issueIid')}/notes`);
    }

    async addComment(issueIid, body) {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/issues/${wire.number(issueIid, 'issueIid')}/notes`, {
            method: 'POST',
            body: JSON.stringify({ body })
        });
    }

    // ========== MERGE REQUESTS ==========
    async listMRs(options = {}) {
        const state = options.state || 'opened';
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/merge_requests?state=${encodeURIComponent(state)}`);
    }

    async getMR(mrIid) {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/merge_requests/${wire.number(mrIid, 'mrIid')}`);
    }

    async mergeMR(mrIid, options = {}) {
        const { should_remove_source_branch } = options;
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/merge_requests/${wire.number(mrIid, 'mrIid')}/merge`, {
            method: 'PUT',
            body: JSON.stringify({ should_remove_source_branch })
        });
    }

    // ========== REPO INFO ==========
    async getRepoDetails() {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}`);
    }

    async getLanguages() {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/languages`);
    }

    async getTags() {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/repository/tags`);
    }

    async getContributors() {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/repository/contributors`);
    }

    // ========== PIPELINES (GitLab CI) ==========
    async getPipelines(options = {}) {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/pipelines`, {
            ...options
        });
    }

    async getPipeline(pipelineId) {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/pipelines/${wire.number(pipelineId, 'pipelineId')}`);
    }

    async triggerPipeline(ref = 'main') {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/pipeline`, {
            method: 'POST',
            body: JSON.stringify({ ref })
        });
    }

    async getPipelineJobs(pipelineId) {
        return await this._request(`/projects/${encodeURIComponent(this.repo)}/pipelines/${wire.number(pipelineId, 'pipelineId')}/jobs`);
    }

    // ========== CHECKS (GitLab merges) ==========
    async getCheckRuns(sha) {
        // Get merge requests that contain this commit
        const mrs = await this.listMRs();
        return { check_runs: mrs.filter(mr => mr.sha === sha) };
    }

    // ========== ALIASES (for compatibility) ==========
    async getWorkflows() {
        // GitLab doesn't have "workflows" but has pipelines
        return await this.getPipelines();
    }

    async getWorkflowRuns(workflowId) {
        return await this.getPipeline(workflowId);
    }

    async triggerWorkflow(workflowId, ref = 'main') {
        return await this.triggerPipeline(ref);
    }

    // ========== STATUS ==========
    async getStatus() {
        const details = await this.getRepoDetails();
        const branches = await this.listBranches();
        const mrs = await this.listMRs();
        return {
            owner: this.repo.split('/')[0],
            repo: this.repo.split('/')[1],
            defaultBranch: details.default_branch,
            branches: branches.length,
            openMRs: mrs.length,
            private: details.visibility === 'private',
            updated: details.last_activity_at
        };
    }
}

module.exports = { GitLabProvider };