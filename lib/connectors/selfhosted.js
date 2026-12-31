const path = require('path');
const errors = require('../error');  // (pass 169) backbone wiring: coded errors

class SelfHostedProvider extends require("../remote").GitProvider {
    constructor(config = {}) {
        super({ ...config, type: 'selfhosted' });
        // Explicit opt-in only. Selfhosted executes real git operations
        // (add/commit/push) against the git remote in the current working
        // directory, so "always configured" made every sync.pushAll()
        // broadcast side-effecting git commands in whatever CWD it ran in —
        // including repos that never asked for it. Configuration sources:
        //   - constructor config: { url } or { remoteUrl }
        //   - environment: VANT_SELFHOSTED_REMOTE (remote name or URL)
        //   - environment: VANT_SELFHOSTED=1 (use default remote 'origin')
        this.url = config.url || config.remoteUrl || process.env.VANT_SELFHOSTED_REMOTE || 'origin';
        // Wave G: token behind auth() — no instance field.
        this._explicit = !!(config.url || config.remoteUrl ||
                            process.env.VANT_SELFHOSTED_REMOTE ||
                            process.env.VANT_SELFHOSTED === '1');
    }

    auth() {
        if (typeof this.config?.token === 'string' && this.config.token.length > 0) return this.config.token;
        return process.env.GIT_TOKEN || null;
    }

    isConfigured() {
        // Opt-in semantics: without explicit configuration the provider stays
        // dormant and sync broadcasts skip it entirely. (Previously hardcoded
        // `true` — see labs/tasks/log/ (session 2026-09-21) for the live-fire
        // demonstration of why that was a hazard.)
        return this._explicit;
    }

    async getRepoInfo() {
        const remoteUrl = this._gitExec(['remote', 'get-url', this._gitRef(this.url, 'remote name')]).trim();

        // Parse owner/repo from URL
        let owner = '', repo = '';

        if (remoteUrl.includes('github.com')) {
            const match = remoteUrl.match(/github\.com[/:]([^/]+)\/([^/.]+)/);
            if (match) { owner = match[1]; repo = match[2]; }
        } else if (remoteUrl.includes('gitlab.com')) {
            const match = remoteUrl.match(/gitlab\.com[/:]([^/]+)\/([^/.]+)/);
            if (match) { owner = match[1]; repo = match[2]; }
        } else {
            // Generic - use directory name (argv-array, no shell util spawn)
            repo = path.basename(process.cwd());
        }

        return { owner, repo, url: remoteUrl };
    }

    async listBranches() {
        const output = this._gitExec(['branch', '-a']);
        return output.split('\n').map(b => b.trim()).filter(b => b);
    }

    async currentBranch() {
        return this._gitExec(['branch', '--show-current']).trim();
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
        } else if (options.files?.length) {
            this._gitExec(['add', '--', ...options.files]);
        }

        this._gitExec(['commit', '-m', String(message)]);
        return true;
    }

    async push(branch = null) {
        const branchName = this._gitRef(branch || await this.currentBranch(), 'branch name');
        this._gitExec(['push', '-u', this._gitRef(this.url, 'remote name'), branchName]);
        return branchName;
    }

    async pull(branch = null) {
        const branchName = this._gitRef(branch || await this.currentBranch(), 'branch name');
        this._gitExec(['pull', this._gitRef(this.url, 'remote name'), branchName]);
        return branchName;
    }

    async createPR(options) {
        // Self-hosted doesn't have PRs - just push
        await this.push(options.source);
        return { url: null, message: 'Self-hosted - branch pushed, no PR API' };
    }

    async getPRStatus(_prId) {
        return { message: 'Self-hosted - no PR API' };
    }

    async updateAvatar(_imagePath) {
        throw new errors.VantError('Self-hosted does not support avatar API. Use stego snapshot instead.', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    // ========== ISSUES ==========
    async getIssues(_options = {}) {
        throw new errors.VantError('Issues not supported on self-hosted git. Use GitHub/GitLab/Bitbucket provider.', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    async createIssue(_options) {
        throw new errors.VantError('Issues not supported on self-hosted git.', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    async closeIssue(_id) {
        throw new errors.VantError('Issues not supported on self-hosted git.', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    async getIssue(_id) {
        throw new errors.VantError('Issues not supported on self-hosted git.', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    // ========== COMMENTS ==========
    async getComments(_issueId) {
        throw new errors.VantError('Issues not supported on self-hosted git.', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    async addComment(_issueId, _body) {
        throw new errors.VantError('Issues not supported on self-hosted git.', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    // ========== PULL REQUESTS ==========
    async listPRs(_options = {}) {
        throw new errors.VantError('PRs not supported on self-hosted git. Use GitHub/GitLab/Bitbucket provider.', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    async getPR(_id) {
        throw new errors.VantError('PRs not supported on self-hosted git.', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    async mergePR(_id, _options) {
        throw new errors.VantError('PRs not supported on self-hosted git.', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    // ========== REPO INFO ==========
    async getRepoDetails() {
        const info = await this.getRepoInfo();
        const branches = await this.listBranches();
        const branch = await this.currentBranch();
        return {
            owner: info.owner,
            repo: info.repo,
            url: info.url,
            defaultBranch: 'main',
            branches: branches.length,
            currentBranch: branch
        };
    }

    async getLanguages() {
        return { unknown: true };
    }

    async getTags() {
        try {
            const output = this._gitExec(['tag']);
            return output.split('\n').map(t => t.trim()).filter(t => t);
        } catch (e) {
            return [];
        }
    }

    async getContributors() {
        try {
            const output = this._gitExec(['shortlog', '-sne']);
            return output.split('\n').map(l => l.trim()).filter(l => l);
        } catch (e) {
            return [];
        }
    }

    // ========== STATUS ==========
    async getStatus() {
        const info = await this.getRepoInfo();
        const branches = await this.listBranches();
        const current = await this.currentBranch();
        return {
            owner: info.owner,
            repo: info.repo,
            type: 'selfhosted',
            defaultBranch: 'main',
            branches: branches.length,
            currentBranch: current,
            openPRs: 'N/A',
            private: null,
            updated: new Date().toISOString()
        };
    }

    getType() {
        return 'selfhosted';
    }
}

/**
 * Detect provider from git remote URL
 * @returns {string} Provider type
 */
function detectProvider() {
    try {
        const { execSync } = require('child_process');
        const remoteUrl = execSync('git remote get-url origin', { encoding: 'utf8' }).trim();

        if (remoteUrl.includes('github.com') || remoteUrl.includes('github')) {
            return 'github';
        } else if (remoteUrl.includes('gitlab.com') || remoteUrl.includes('gitlab')) {
            return 'gitlab';
        } else if (remoteUrl.includes('bitbucket.org') || remoteUrl.includes('bitbucket')) {
            return 'bitbucket';
        } else {
            return 'selfhosted';
        }
    } catch (e) {
        return 'selfhosted'; // Default fallback
    }
}

/**
 * Get provider instance
 * @param {string} type - Provider type override
 * @param {object} config - Configuration override
 * @returns {GitProvider}
 */
function _getProvider(type = null, config = {}) {
    const providerType = type || detectProvider();

    switch (providerType) {
        case 'github':
            return new GitHubProvider(config);
        case 'gitlab':
            return new GitLabProvider(config);
        case 'bitbucket':
            return new BitbucketProvider(config);
        case 'selfhosted':
        default:
            return new SelfHostedProvider(config);
    }
}

/**
 * Get all available providers
 * @returns {object} Provider instances
 */
function _getAllProviders(config = {}) {
    return {
        github: new GitHubProvider(config),
        gitlab: new GitLabProvider(config),
        bitbucket: new BitbucketProvider(config),
        selfhosted: new SelfHostedProvider(config)
    };
}

module.exports = { SelfHostedProvider };


module.exports = { SelfHostedProvider };