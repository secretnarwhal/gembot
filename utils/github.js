/**
 * Minimal GitHub REST client for the GitHub plugin and PR reminders.
 *
 * HARD LIMITS, enforced in request() so no caller (plugin, reminder job or
 * future AI-written code) can get around them:
 *  - a repository can never be deleted
 *  - the branches in PROTECTED_BRANCHES can never be deleted or renamed
 *
 * Who may ask for what is decided in utils/authGate.js, not here.
 */

const API_BASE = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const PROTECTED_BRANCHES = new Set(['main', 'dev']);
const REPO_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

class GitHubError extends Error {
    constructor(message, status) {
        super(message);
        this.name = 'GitHubError';
        this.status = status;
    }
}

const isConfigured = () => Boolean(process.env.GITHUB_TOKEN);

function isValidRepo(repo) {
    return typeof repo === 'string' && REPO_NAME.test(repo);
}

// "refs/heads/Main" -> "Main"
function branchName(ref) {
    return String(ref ?? '').trim().replace(/^refs\/heads\//, '').replace(/^heads\//, '');
}

// Case-insensitive on purpose: "Main" and "DEV" are protected too.
function isProtectedBranch(ref) {
    return PROTECTED_BRANCHES.has(branchName(ref).toLowerCase());
}

/**
 * Throws if a request would break a hard limit. Looks at the final method and
 * path, so it holds no matter which helper (or raw request) built the call.
 */
function assertAllowed(method, path) {
    const verb = String(method).toUpperCase();
    let clean;
    try {
        clean = decodeURIComponent(String(path).split('?')[0]).replace(/\/+$/, '');
    } catch (e) {
        throw new GitHubError('Refused: malformed GitHub API path.', 400);
    }

    if (verb === 'DELETE' && /^\/repos\/[^/]+\/[^/]+$/.test(clean)) {
        throw new GitHubError('Refused: Gem is never allowed to delete a repository.', 403);
    }

    const ref = clean.match(/^\/repos\/[^/]+\/[^/]+\/git\/refs\/(.+)$/);
    if (verb === 'DELETE' && ref && isProtectedBranch(ref[1])) {
        throw new GitHubError(`Refused: Gem is never allowed to delete the "${branchName(ref[1])}" branch.`, 403);
    }

    const rename = clean.match(/^\/repos\/[^/]+\/[^/]+\/branches\/(.+)\/rename$/);
    if (rename && isProtectedBranch(rename[1])) {
        throw new GitHubError(`Refused: Gem is never allowed to rename the "${rename[1]}" branch away.`, 403);
    }
}

async function request(method, path, body) {
    assertAllowed(method, path);
    if (!isConfigured()) throw new GitHubError('GITHUB_TOKEN is not set in .env, so GitHub is not connected.', 401);

    const response = await fetch(`${API_BASE}${path}`, {
        method,
        headers: {
            'Authorization': `Bearer ${process.env.GITHUB_TOKEN}`,
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': API_VERSION,
            'User-Agent': 'gembot',
            ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        body: body ? JSON.stringify(body) : undefined
    });

    if (response.status === 204) return null;
    const data = await response.json().catch(() => null);
    if (!response.ok) {
        const details = (data?.errors || []).map(e => e.message || e.code).filter(Boolean).join('; ');
        throw new GitHubError(`GitHub ${response.status}: ${data?.message || response.statusText}${details ? ` (${details})` : ''}`, response.status);
    }
    return data;
}

function query(params) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
    }
    const text = search.toString();
    return text ? `?${text}` : '';
}

const ref = (branch) => `heads/${branchName(branch).split('/').map(encodeURIComponent).join('/')}`;

// --- Repository ---

const getRepo = (repo) => request('GET', `/repos/${repo}`);

// --- Issues ---

async function listIssues(repo, { state = 'open', labels, limit = 20 } = {}) {
    const items = await request('GET', `/repos/${repo}/issues${query({ state, labels, per_page: 100, sort: 'updated' })}`);
    // The issues endpoint also returns pull requests
    return items.filter(item => !item.pull_request).slice(0, limit);
}

const getIssue = (repo, number) => request('GET', `/repos/${repo}/issues/${number}`);
const listComments = (repo, number, limit = 10) => request('GET', `/repos/${repo}/issues/${number}/comments${query({ per_page: limit })}`);
const createIssue = (repo, fields) => request('POST', `/repos/${repo}/issues`, fields);
const updateIssue = (repo, number, fields) => request('PATCH', `/repos/${repo}/issues/${number}`, fields);
// Works for pull requests too: a PR is an issue as far as comments go
const createComment = (repo, number, body) => request('POST', `/repos/${repo}/issues/${number}/comments`, { body });

// --- Pull requests ---

const listPulls = (repo, { state = 'open', limit = 30 } = {}) =>
    request('GET', `/repos/${repo}/pulls${query({ state, per_page: limit, sort: 'updated', direction: 'desc' })}`);
const getPull = (repo, number) => request('GET', `/repos/${repo}/pulls/${number}`);
const listReviews = (repo, number) => request('GET', `/repos/${repo}/pulls/${number}/reviews${query({ per_page: 100 })}`);
const createPull = (repo, fields) => request('POST', `/repos/${repo}/pulls`, fields);
const updatePull = (repo, number, fields) => request('PATCH', `/repos/${repo}/pulls/${number}`, fields);
const requestReviewers = (repo, number, reviewers) =>
    request('POST', `/repos/${repo}/pulls/${number}/requested_reviewers`, { reviewers });

/**
 * Merge a pull request. If the repo auto-deletes merged branches and the PR's
 * head is a protected branch (e.g. dev -> main), put the branch straight back.
 */
async function mergePull(repo, number, { method = 'merge', title, message } = {}) {
    const pull = await getPull(repo, number);
    const head = pull.head?.ref;
    const guardHead = isProtectedBranch(head) && pull.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();

    const result = await request('PUT', `/repos/${repo}/pulls/${number}/merge`, {
        merge_method: method, commit_title: title, commit_message: message, sha: pull.head?.sha
    });

    let restoredBranch = null;
    if (guardHead && !(await branchExists(repo, head))) {
        await createBranch(repo, head, pull.head.sha);
        restoredBranch = head;
    }
    return { ...result, restoredBranch };
}

/**
 * The repo settings auto-merge depends on, in the REST field names. GraphQL is
 * asked first because the REST repo response leaves these out for tokens
 * without the Administration permission; REST is the fallback.
 */
async function getMergeSettings(repo) {
    const [owner, name] = repo.split('/');
    try {
        const data = await request('POST', '/graphql', {
            query: 'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { nameWithOwner autoMergeAllowed deleteBranchOnMerge mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed } }',
            variables: { owner, name }
        });
        const r = data?.data?.repository;
        if (r) {
            return {
                full_name: r.nameWithOwner, allow_auto_merge: r.autoMergeAllowed, delete_branch_on_merge: r.deleteBranchOnMerge,
                allow_merge_commit: r.mergeCommitAllowed, allow_squash_merge: r.squashMergeAllowed, allow_rebase_merge: r.rebaseMergeAllowed
            };
        }
    } catch (e) { /* fall back to REST */ }
    return getRepo(repo);
}

/**
 * Whether a pull request can offer an "enable auto-merge" button: the repo has
 * auto-merge switched on, and merging it wouldn't make GitHub auto-delete a
 * protected head branch (e.g. dev -> main). mergePull() can put such a branch
 * back, but auto-merge happens on GitHub's side later, where we can't.
 *
 * @returns {{method: string}|{reason: string}}
 */
function autoMergeOptions(repoInfo, pull) {
    if (!repoInfo?.allow_auto_merge) return { reason: 'Auto-merge is not enabled for this repository.' };
    if (pull.draft) return { reason: 'Draft pull requests cannot be merged.' };
    if (pull.auto_merge) return { reason: 'Auto-merge is already enabled.' };

    const sameRepoHead = pull.head?.repo?.full_name?.toLowerCase() === repoInfo.full_name?.toLowerCase();
    if (repoInfo.delete_branch_on_merge && sameRepoHead && isProtectedBranch(pull.head?.ref)) {
        return { reason: `Merging would auto-delete the protected "${branchName(pull.head.ref)}" branch.` };
    }

    const method = [['merge', 'allow_merge_commit'], ['squash', 'allow_squash_merge'], ['rebase', 'allow_rebase_merge']]
        .find(([, flag]) => repoInfo[flag] !== false)?.[0];
    return method ? { method } : { reason: 'The repository allows no merge method.' };
}

// Auto-merge can only be enabled through GraphQL; REST has no endpoint for it.
async function enableAutoMerge(repo, number, method = 'merge') {
    const pull = await getPull(repo, number);
    if (pull.state !== 'open' || pull.merged_at) throw new GitHubError(`Pull request #${number} is not open.`, 409);

    const data = await request('POST', '/graphql', {
        query: 'mutation($id: ID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) { pullRequest { number autoMergeRequest { enabledAt mergeMethod } } } }',
        variables: { id: pull.node_id, method: String(method).toUpperCase() }
    });
    if (data?.errors?.length) {
        throw new GitHubError(`GitHub: ${data.errors.map(e => e.message).join('; ')}`, 422);
    }
    return data?.data?.enablePullRequestAutoMerge?.pullRequest;
}

// --- Branches ---

const listBranches = (repo, limit = 100) => request('GET', `/repos/${repo}/branches${query({ per_page: limit })}`);
const getBranchRef = (repo, branch) => request('GET', `/repos/${repo}/git/ref/${ref(branch)}`);

async function branchExists(repo, branch) {
    try {
        await getBranchRef(repo, branch);
        return true;
    } catch (error) {
        if (error.status === 404) return false;
        throw error;
    }
}

const createBranch = (repo, branch, sha) =>
    request('POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${branchName(branch)}`, sha });
const deleteBranch = (repo, branch) => request('DELETE', `/repos/${repo}/git/refs/${ref(branch)}`);

module.exports = {
    GitHubError, PROTECTED_BRANCHES,
    isConfigured, isValidRepo, isProtectedBranch, branchName, assertAllowed, request,
    getRepo,
    listIssues, getIssue, listComments, createIssue, updateIssue, createComment,
    listPulls, getPull, listReviews, createPull, updatePull, requestReviewers, mergePull, getMergeSettings, autoMergeOptions, enableAutoMerge,
    listBranches, getBranchRef, branchExists, createBranch, deleteBranch
};
