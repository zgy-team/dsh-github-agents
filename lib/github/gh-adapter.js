import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assert, DgaError } from '../domain/errors.js';

const execFileAsync = promisify(execFile);
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const SHA = /^[a-f0-9]{40}$/;

async function defaultExec(command, args, options = {}) {
  try {
    const result = await execFileAsync(command, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...options });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  } catch (error) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', exitCode: typeof error.code === 'number' ? error.code : 1, code: error.code, message: error.message };
  }
}

/**
 * Trusted controller GitHub/Git adapter. Uses fixed argv with execFile (no shell),
 * `gh` keyring credentials, and never passes --force or --admin to git/gh.
 */
export class GhGitHubAdapter {
  constructor({ exec = defaultExec, gh = 'gh', git = 'git' } = {}) {
    this.exec = exec; this.gh = gh; this.git = git;
  }
  async _run(command, args, options, errorCode) {
    const result = await this.exec(command, args, options);
    if (result.exitCode !== 0) {
      const detail = `${result.stderr || result.stdout || result.message || ''}`.trim().slice(0, 2000);
      throw new DgaError(errorCode, `${command} ${args[0] ?? ''} failed (exit ${result.exitCode}): ${detail}`, { command, args: args.slice(0, 2), exitCode: result.exitCode });
    }
    return result.stdout;
  }
  _repo(fullName) { assert(REPO.test(fullName ?? ''), 'invalid_repository', 'repository must be owner/name'); return fullName; }
  _branch(branch) { assert(BRANCH.test(branch ?? '') && !branch.startsWith('-') && !branch.includes('..'), 'invalid_branch', 'unsafe branch name'); return branch; }
  _workspace(dir) { assert(typeof dir === 'string' && /^[A-Za-z]:[\\/]|^\//.test(dir), 'invalid_workspace', 'repository workspaceDir must be an absolute controller-owned path'); return dir; }
  async _assertOrigin(fullName, workspaceDir) {
    const raw = (await this._run(this.git, ['-C', workspaceDir, 'remote', 'get-url', 'origin'], {}, 'git_origin_unavailable')).trim();
    const match = raw.match(/^https:\/\/github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i)
      ?? raw.match(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
    assert(match && match[1].toLowerCase() === fullName.toLowerCase(), 'push_remote_mismatch', 'workspace origin does not identify the approved repository');
  }
  async _ghJson(args, options = {}) {
    const stdout = await this._run(this.gh, args, options, 'github_command_failed');
    try { return JSON.parse(stdout); } catch { throw new DgaError('github_response_invalid', 'GitHub CLI returned invalid JSON'); }
  }
  async currentUser() { return (await this._run(this.gh, ['api', 'user', '--jq', '.login'], {}, 'github_auth_failed')).trim(); }
  async push({ fullName, workspaceDir, branch, candidateSha }) {
    this._repo(fullName); this._branch(branch); this._workspace(workspaceDir); assert(SHA.test(candidateSha ?? ''), 'candidate_sha_required', 'push requires exact candidate SHA');
    await this._assertOrigin(fullName, workspaceDir);
    await this._run(this.git, ['-C', workspaceDir, 'cat-file', '-e', `${candidateSha}^{commit}`], {}, 'candidate_missing_in_checkout');
    await this._run(this.git, ['-C', workspaceDir, 'push', '--no-verify', 'origin', `${candidateSha}:refs/heads/${branch}`], {}, 'git_push_failed');
    const out = await this._run(this.git, ['-C', workspaceDir, 'ls-remote', 'origin', `refs/heads/${branch}`], {}, 'git_verify_push_failed');
    const sha = out.trim().split(/\s+/)[0];
    if (sha !== candidateSha) throw new DgaError('push_receipt_mismatch', 'remote branch head differs from the approved SHA');
    return { sha, branch, remote: 'origin' };
  }
  async createPr({ fullName, base, head, title, body }) {
    this._repo(fullName); this._branch(base); this._branch(head);
    const args = ['pr', 'create', `--repo=${fullName}`, `--base=${base}`, `--head=${head}`, `--title=${title ?? ''}`, `--body=${body ?? ''}`];
    const stdout = await this._run(this.gh, args, {}, 'github_pr_create_failed');
    const url = (stdout.match(/https:\/\/github\.com\/\S+\/pull\/\d+/g) ?? []).at(-1);
    assert(url, 'pr_receipt_invalid', `gh pr create did not return a PR URL: ${stdout.slice(0, 300)}`);
    const number = Number(url.match(/\/pull\/(\d+)/)[1]);
    return { number, url, base, head };
  }
  async getPr({ fullName, number }) {
    this._repo(fullName); assert(Number.isInteger(number) && number > 0, 'invalid_pr_number', 'PR number is required');
    const pr = await this._ghJson(['pr', 'view', String(number), `--repo=${fullName}`, '--json', 'number,state,headRefOid,baseRefName,mergeable,mergeStateStatus,mergeCommit,statusCheckRollup,url']);
    return { ...pr, mergeCommitOid: pr.mergeCommit?.oid ?? null };
  }
  /** Authoritative remote reads used to reconcile an uncertain earlier write. */
  async getBranch({ fullName, branch }) {
    this._repo(fullName); this._branch(branch);
    const endpoint = `repos/${fullName}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`;
    const result = await this.exec(this.gh, ['api', endpoint], {});
    if (result.exitCode !== 0) {
      const detail = `${result.stderr || result.stdout || result.message || ''}`;
      if (/404|not found|does not exist/i.test(detail)) return null;
      throw new DgaError('github_branch_read_failed', `could not read remote branch ${branch}: ${detail.trim().slice(0, 500)}`);
    }
    try {
      const parsed = JSON.parse(result.stdout);
      const sha = parsed?.object?.sha ?? null;
      assert(parsed?.ref === `refs/heads/${branch}` && (sha === null || SHA.test(sha)), 'github_response_invalid', 'GitHub returned an unexpected branch reference');
      return sha ? { branch, sha } : null;
    } catch (error) {
      if (error instanceof DgaError) throw error;
      throw new DgaError('github_response_invalid', 'GitHub CLI returned invalid JSON for a branch reference');
    }
  }
  async listIssues({ fullName, limit = 100, timeoutMs = 30000 } = {}) {
    this._repo(fullName);
    assert(Number.isInteger(limit) && limit >= 1 && limit <= 100, 'invalid_issue_limit', 'issue list limit must be between 1 and 100');
    assert(Number.isInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 120000, 'invalid_issue_timeout', 'issue list timeout must be between 1000 and 120000 ms');
    const list = await this._ghJson(['issue', 'list', `--repo=${fullName}`, '--state=open', `--limit=${limit}`, '--json', 'number,title,body,url,state,author,labels,createdAt,updatedAt'], { timeout: timeoutMs });
    assert(Array.isArray(list), 'github_response_invalid', 'GitHub returned an invalid issue list');
    for (const issue of list) {
      assert(issue && Number.isInteger(issue.number) && issue.number > 0 && issue.state === 'OPEN'
        && typeof issue.title === 'string' && issue.title.trim().length > 0, 'github_response_invalid', 'GitHub returned an invalid open issue');
    }
    return list;
  }
  async getIssue({ fullName, issueNumber }) {
    this._repo(fullName); assert(Number.isInteger(issueNumber) && issueNumber > 0, 'invalid_issue', 'issueNumber must be a positive integer');
    const issue = await this._ghJson(['issue', 'view', String(issueNumber), `--repo=${fullName}`, '--json', 'number,state,closedAt,url']);
    assert(issue && issue.number === issueNumber, 'issue_receipt_invalid', 'GitHub returned a different issue');
    return { issueNumber: issue.number, state: issue.state, closedAt: issue.closedAt ?? null, url: issue.url ?? null };
  }
  async findPr({ fullName, head, base = null }) {
    this._repo(fullName); this._branch(head);
    const list = await this._ghJson(['pr', 'list', `--repo=${fullName}`, `--head=${head}`, '--state=all', '--limit=20', '--json', 'number,state,headRefName,headRefOid,baseRefName,mergeCommit,url']);
    assert(Array.isArray(list), 'github_response_invalid', 'GitHub returned an invalid PR list');
    return list.filter((pr) => pr && pr.headRefName === head && (base === null || pr.baseRefName === base)).map((pr) => ({ ...pr, mergeCommitOid: pr.mergeCommit?.oid ?? null }));
  }
  async listReviews({ fullName, number }) {
    this._repo(fullName); assert(Number.isInteger(number) && number > 0, 'invalid_pr_number', 'PR number is required');
    const list = await this._ghJson(['api', `repos/${fullName}/pulls/${number}/reviews?per_page=100`]);
    assert(Array.isArray(list), 'github_response_invalid', 'GitHub returned an invalid review list');
    return list.filter((review) => review && Number.isInteger(review.id)).map((review) => ({ reviewId: review.id, state: review.state, commitOid: review.commit_id ?? null, body: review.body ?? '', submittedAt: review.submitted_at ?? null }));
  }
  async merge({ fullName, number, method, expectedHeadOid }) {
    this._repo(fullName); assert(['merge', 'squash', 'rebase'].includes(method), 'invalid_merge_method', 'invalid merge method'); assert(SHA.test(expectedHeadOid ?? ''), 'candidate_sha_required', 'merge requires exact head SHA');
    const stdout = await this._run(this.gh, ['pr', 'merge', String(number), `--repo=${fullName}`, `--${method}`, `--match-head-commit=${expectedHeadOid}`], { timeout: 120000 }, 'github_merge_failed');
    const pr = await this.getPr({ fullName, number });
    return { merged: pr.state === 'MERGED', sha: pr.mergeCommitOid, state: pr.state, stdout: stdout.slice(0, 500) };
  }
  async submitReview({ fullName, number, commitOid, event, body }) {
    this._repo(fullName); assert(Number.isInteger(number) && number > 0, 'invalid_pr_number', 'PR number is required');
    assert(SHA.test(commitOid ?? ''), 'candidate_sha_required', 'review requires the exact candidate SHA');
    assert(event === 'APPROVE' || event === 'REQUEST_CHANGES', 'invalid_review_event', 'review event must be APPROVE or REQUEST_CHANGES');
    const review = await this._ghJson(['api', '--method', 'POST', `repos/${fullName}/pulls/${number}/reviews`,
      '-f', `commit_id=${commitOid}`, '-f', `event=${event}`, '-f', `body=${String(body ?? '')}`]);
    assert(review && Number.isInteger(review.id) && review.commit_id === commitOid, 'review_receipt_invalid', 'GitHub did not return a review bound to the approved candidate SHA');
    return { reviewId: review.id, state: review.state, commitOid: review.commit_id, body: review.body ?? null, htmlUrl: review.html_url ?? null, submittedAt: review.submitted_at ?? null };
  }
  async closeIssue({ fullName, issueNumber }) {
    this._repo(fullName); assert(Number.isInteger(issueNumber) && issueNumber > 0, 'invalid_issue', 'issueNumber must be a positive integer');
    const before = await this._ghJson(['issue', 'view', String(issueNumber), `--repo=${fullName}`, '--json', 'number,state,closedAt']);
    assert(before && before.number === issueNumber, 'issue_receipt_invalid', 'GitHub returned a different issue');
    if (before.state === 'CLOSED') return { closed: true, alreadyClosed: true, issueNumber, state: 'CLOSED', closedAt: before.closedAt ?? null };
    assert(before.state === 'OPEN', 'issue_not_open', `issue is in unexpected state: ${before.state}`);
    await this._run(this.gh, ['issue', 'close', String(issueNumber), `--repo=${fullName}`, '--reason', 'completed'], {}, 'github_issue_close_failed');
    const after = await this._ghJson(['issue', 'view', String(issueNumber), `--repo=${fullName}`, '--json', 'number,state,closedAt']);
    assert(after && after.number === issueNumber && after.state === 'CLOSED', 'issue_close_unconfirmed', 'GitHub did not confirm that the issue is closed');
    return { closed: true, alreadyClosed: false, issueNumber, state: 'CLOSED', closedAt: after.closedAt ?? null };
  }
  async createRevertPr({ fullName, workspaceDir, mergeSha, baseBranch, branch, title }) {
    this._repo(fullName); this._workspace(workspaceDir); this._branch(baseBranch); this._branch(branch); assert(SHA.test(mergeSha ?? ''), 'merge_sha_required', 'merge SHA is required');
    await this._assertOrigin(fullName, workspaceDir);
    const existing = await this.exec(this.git, ['-C', workspaceDir, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`], {});
    if (existing.exitCode === 0 && existing.stdout.trim()) throw new DgaError('rollback_branch_exists', 'rollback branch already exists; refusing to overwrite it');
    await this._run(this.git, ['-C', workspaceDir, 'fetch', 'origin', baseBranch], {}, 'git_fetch_failed');
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'dga-revert-'));
    try {
      await this._run(this.git, ['-C', workspaceDir, 'worktree', 'add', '--detach', temporary, mergeSha], {}, 'revert_worktree_failed');
      const parents = (await this._run(this.git, ['-C', temporary, 'rev-list', '--parents', '-n', '1', mergeSha], {}, 'git_revert_inspect_failed')).trim().split(/\s+/);
      const revertArgs = ['-C', temporary, '-c', 'user.name=DGA Controller', '-c', 'user.email=dga-controller@localhost', 'revert'];
      if (parents.length > 2) revertArgs.push('-m', '1');
      revertArgs.push('--no-edit', mergeSha, '--');
      await this._run(this.git, revertArgs, {}, 'git_revert_conflict');
      const revertSha = (await this._run(this.git, ['-C', temporary, 'rev-parse', 'HEAD'], {}, 'git_revert_inspect_failed')).trim();
      assert(SHA.test(revertSha), 'git_revert_inspect_failed', 'revert did not produce a commit (conflicts require manual resolution)');
      await this._run(this.git, ['-C', temporary, 'push', '--no-verify', 'origin', `${revertSha}:refs/heads/${branch}`], {}, 'git_push_failed');
      const pr = await this.createPr({ fullName, base: baseBranch, head: branch, title: title ?? 'Revert', body: `Controller-generated revert of ${mergeSha}. This PR was created only after explicit maintainer approval and requires its own merge approval.` });
      return { ...pr, branch, revertSha };
    } finally {
      // The temporary worktree is controller-owned, but cleanup still never forces:
      // if git refuses (for example after a revert conflict), keep it for inspection.
      const removed = await this.exec(this.git, ['-C', workspaceDir, 'worktree', 'remove', temporary], {});
      if (removed.exitCode === 0) await rm(temporary, { recursive: true, force: true }).catch(() => {});
    }
  }
}
