import { randomUUID } from 'node:crypto';
import { Ledger } from '../storage/ledger.js';
import { assert, DgaError } from '../domain/errors.js';
import { DEFAULT_CONFIG, validateConfig, configRevision, executionBlockers } from '../config/registry.js';
import { ACTIONS, assertHumanActor, buildIntent, sha256, approvalMatches, uniqueEffectKey, isAllowedBranch } from '../domain/intents.js';

const nowIso = (clock) => clock().toISOString();
const STATE = Object.freeze({
  run: ['planned', 'awaiting_approval', 'changes_required', 'failed', 'blocked'],
  push: ['candidate_ready'],
  create_pr: ['pushed', 'changes_required'],
  submit_review: ['pr_open', 'changes_requested'],
  merge: ['pr_open', 'changes_requested'],
  close_issue: ['pr_open', 'done', 'merged'],
  rollback: ['done', 'merged', 'closed', 'rollback_failed'],
});

function normalizeIssue(issue, repo) {
  assert(issue && Number.isInteger(issue.number) && issue.number > 0 && issue.state === 'OPEN', 'github_response_invalid', 'issue intake accepts only valid open issues');
  assert(typeof issue.title === 'string' && issue.title.trim().length > 0, 'github_response_invalid', 'issue title is missing');
  const expectedUrl = `https://github.com/${repo.fullName}/issues/${issue.number}`;
  assert(typeof issue.url === 'string' && issue.url.toLowerCase() === expectedUrl.toLowerCase(), 'github_response_invalid', 'issue URL does not match the configured repository and issue');
  const labels = Array.isArray(issue.labels) ? issue.labels.slice(0, 20).map((label) => typeof label === 'string' ? label : label?.name).filter((name) => typeof name === 'string').map((name) => name.slice(0, 100)) : [];
  const author = typeof issue.author === 'string' ? issue.author : issue.author?.login;
  const normalized = {
    repoId: repo.id, issueNumber: issue.number, title: issue.title.trim().slice(0, 200), body: String(issue.body ?? '').slice(0, 20000),
    url: expectedUrl, remoteState: 'OPEN', author: typeof author === 'string' ? author.slice(0, 128) : null, labels,
    remoteCreatedAt: typeof issue.createdAt === 'string' ? issue.createdAt.slice(0, 40) : null,
    remoteUpdatedAt: typeof issue.updatedAt === 'string' ? issue.updatedAt.slice(0, 40) : null,
  };
  return { ...normalized, contentHash: sha256(JSON.stringify(normalized)) };
}

/**
 * Single controller service shared by CLI, DSH panel and tests.
 * It owns no host APIs; workers and GitHub are injected ports.
 */
export class TaskService {
  constructor({ dbPath = ':memory:', config = validateConfig({}), workerRunner = null, freshGateRunner = null, github = null, runtimeAdmission = null, clock = () => new Date(), ownerId = `controller-${randomUUID()}`, pageNonce = randomUUID(), trustedActors = null, autoStartScheduler = true } = {}) {
    this.ledger = new Ledger(dbPath);
    this.config = validateConfig(config);
    this.workerRunner = workerRunner;
    this.freshGateRunner = freshGateRunner;
    this.github = github;
    this.runtimeAdmission = runtimeAdmission;
    this.clock = clock;
    this.ownerId = ownerId;
    this.pageNonce = pageNonce;
    this.autoStartScheduler = autoStartScheduler;
    // Human identity is explicit at every approval. The trusted controller may optionally restrict allowed actors.
    this.trustedActors = trustedActors ? new Set(trustedActors) : null;
    this.active = new Map();
    this.gates = new Map();
    this.schedulerTimer = null;
    this.issuePollPromise = null;
    this.nextIssuePollAt = 0;
    this.lastIssuePoll = null;
    this.closed = false;
    this.saveConfig(this.config, 'controller');
  }
  startScheduler() {
    if (this.schedulerTimer || this.closed) return false;
    const interval = Math.max(100, Math.min(1000, this.config.scheduler.heartbeatMs));
    this.schedulerTimer = setInterval(() => {
      void this.tick().catch((error) => { try { this._log(null, 'scheduler_error', 'scheduler', { code: error.code ?? null, message: String(error.message).slice(0, 500) }); } catch { /* ledger may be closing */ } });
    }, interval);
    this.schedulerTimer.unref?.();
    void this.tick().catch(() => {});
    return true;
  }
  stopScheduler() {
    if (!this.schedulerTimer) return false;
    clearInterval(this.schedulerTimer);
    this.schedulerTimer = null;
    return true;
  }
  _syncScheduler() {
    this.nextIssuePollAt = 0;
    if (this.autoStartScheduler && (this.config.scheduler.autoClaim || this.config.issueIntake.enabled)) this.startScheduler(); else this.stopScheduler();
  }
  close() { this.stopScheduler(); if (this.closed) return; this.closed = true; this.ledger.close(); }
  async dispose() {
    this.stopScheduler();
    await Promise.allSettled([...this.active.values()].map((entry) => entry.promise));
    await Promise.allSettled([...this.gates.values()]);
    if (this.issuePollPromise) await Promise.allSettled([this.issuePollPromise]);
    this.close();
  }
  now() { return nowIso(this.clock); }
  saveConfig(input, actor = 'maintainer') {
    assertHumanActor(actor);
    assert(this.trustedActors === null || this.trustedActors.has(actor), 'actor_not_trusted', 'actor is not in the controller trusted actor list');
    const config = validateConfig(input);
    const json = JSON.stringify(config);
    const hash = configRevision(config);
    this.ledger.saveConfig(json, hash, actor);
    this.config = config;
    this._syncScheduler();
    return { revision: hash, config, blockers: executionBlockers(config) };
  }
  currentConfigSnapshot() { return { config: this.config, revision: configRevision(this.config), blockers: executionBlockers(this.config) }; }

  issueIntakeSnapshot() {
    return {
      enabled: this.config.issueIntake.enabled, mode: this.config.issueIntake.mode,
      intervalMs: this.config.issueIntake.intervalMs, limit: this.config.issueIntake.limit,
      pending: this.closed ? null : this.ledger.countPendingIssues(), polling: Boolean(this.issuePollPromise), lastPoll: this.lastIssuePoll,
      automaticReplies: 'unavailable',
    };
  }
  _maybePollIssues() {
    if (this.closed || !this.config.issueIntake.enabled) return null;
    if (this.issuePollPromise) return this.issuePollPromise;
    const now = this.clock().getTime();
    if (now < this.nextIssuePollAt) return null;
    this.nextIssuePollAt = now + this.config.issueIntake.intervalMs;
    return this.pollIssues();
  }
  pollIssues() {
    if (!this.config.issueIntake.enabled) return Promise.resolve({ enabled: false, discovered: 0, updated: 0, unchanged: 0, errors: [] });
    if (this.closed) return Promise.resolve({ enabled: true, closed: true, discovered: 0, updated: 0, unchanged: 0, errors: [] });
    if (this.issuePollPromise) return this.issuePollPromise;
    const operation = this.#pollOpenIssues();
    this.issuePollPromise = operation;
    const clear = () => { if (this.issuePollPromise === operation) this.issuePollPromise = null; };
    operation.then(clear, clear);
    return operation;
  }
  async #pollOpenIssues() {
    const summary = { enabled: true, discovered: 0, updated: 0, unchanged: 0, errors: [], at: this.now() };
    for (const repo of this.config.repositories) {
      if (this.closed) break;
      try {
        assert(this.github && typeof this.github.listIssues === 'function', 'github_issue_intake_unavailable', 'the configured GitHub adapter does not support issue listing');
        const issues = await this.github.listIssues({ fullName: repo.fullName, limit: this.config.issueIntake.limit, timeoutMs: Math.min(30000, this.config.issueIntake.intervalMs) });
        for (const raw of issues) {
          if (this.closed) break;
          const issue = normalizeIssue(raw, repo);
          const stillConfigured = this.config.issueIntake.enabled && this.config.repositories.some((item) => item.id === repo.id && item.fullName === repo.fullName);
          if (!stillConfigured) break;
          const { entry, outcome } = this.ledger.upsertIssueInbox(issue, this.now());
          summary[outcome] += 1;
          if (outcome !== 'unchanged') {
            this._log(null, outcome === 'discovered' ? 'issue_discovered' : 'issue_updated', 'issue-intake', {
              repoId: repo.id, issueNumber: issue.issueNumber, title: issue.title, url: issue.url,
              reviewStatus: entry.reviewStatus, remoteUpdatedAt: issue.remoteUpdatedAt,
            });
          }
        }
      } catch (error) {
        const failure = { repoId: repo.id, code: error.code ?? 'issue_poll_failed', message: String(error.message).slice(0, 500) };
        summary.errors.push(failure);
        if (!this.closed) this._log(null, 'issue_poll_failed', 'issue-intake', failure);
      }
    }
    this.lastIssuePoll = summary;
    return summary;
  }
  async syncIssueIntake({ actor } = {}) {
    const who = assertHumanActor(actor);
    assert(this.trustedActors === null || this.trustedActors.has(who), 'actor_not_trusted', 'actor is not in the controller trusted actor list');
    const result = await this.pollIssues();
    if (!this.closed) this._log(null, 'issue_poll_requested', who, { discovered: result.discovered, updated: result.updated, errors: result.errors.length });
    return result;
  }
  acceptIssue({ repoId, issueNumber, actor } = {}) {
    const who = assertHumanActor(actor);
    assert(this.trustedActors === null || this.trustedActors.has(who), 'actor_not_trusted', 'actor is not in the controller trusted actor list');
    assert(this.config.repositories.some((repo) => repo.id === repoId), 'repository_not_configured', 'repository is not explicitly configured');
    const entry = this.ledger.getIssueInbox(repoId, issueNumber);
    assert(entry, 'issue_not_found', 'issue is not present in the intake queue');
    if (entry.reviewStatus === 'accepted' && entry.taskId) return { task: this.getTask(entry.taskId), issue: entry, reused: true };
    assert(entry.reviewStatus === 'pending', 'issue_already_reviewed', `issue was already ${entry.reviewStatus}`);
    assert(entry.remoteState === 'OPEN', 'issue_not_open', 'only an open issue can be accepted');
    let task = this.ledger.findActiveTaskByIssue(repoId, issueNumber);
    const reused = Boolean(task);
    if (!task) task = this.createTask({ repoId, issueNumber, title: entry.title, body: entry.body, actor: who });
    const reviewed = this.ledger.reviewIssueInbox(repoId, issueNumber, 'accepted', who, this.now(), task.taskId);
    this._log(task.taskId, 'issue_accepted', who, { repoId, issueNumber, reused });
    return { task: this.getTask(task.taskId), issue: reviewed, reused };
  }
  dismissIssue({ repoId, issueNumber, actor } = {}) {
    const who = assertHumanActor(actor);
    assert(this.trustedActors === null || this.trustedActors.has(who), 'actor_not_trusted', 'actor is not in the controller trusted actor list');
    const entry = this.ledger.getIssueInbox(repoId, issueNumber);
    assert(entry, 'issue_not_found', 'issue is not present in the intake queue');
    if (entry.reviewStatus === 'dismissed') return entry;
    const reviewed = this.ledger.reviewIssueInbox(repoId, issueNumber, 'dismissed', who, this.now());
    this._log(entry.taskId, 'issue_dismissed', who, { repoId, issueNumber });
    return reviewed;
  }

  runtimeSnapshot() {
    const blockers = [...executionBlockers(this.config)];
    const details = this.runtimeAdmission?.admission?.();
    // A controller control exposes admission() as its authoritative state.
    // Do not call status() when admission() exists: status summarizes this
    // snapshot and would create a controller -> snapshot -> controller cycle.
    const rawAdmission = details ? null : (this.runtimeAdmission?.status?.() ?? null);
    const admission = details ? {
      decision: details.decision ?? 'not-attested',
      fingerprint: details.fingerprint ?? null,
      isolationRevision: details.isolationRevision ?? null,
      reasons: details.reasons ?? [],
    } : rawAdmission ? {
      ...rawAdmission,
      decision: rawAdmission.decision ?? rawAdmission.attestation?.decision ?? rawAdmission.runtimeAdmission ?? 'not-attested',
      fingerprint: rawAdmission.fingerprint ?? rawAdmission.attestation?.fingerprint ?? null,
      isolationRevision: rawAdmission.isolationRevision ?? rawAdmission.attestation?.isolationRevision ?? null,
      reasons: rawAdmission.reasons ?? rawAdmission.attestation?.reasons ?? [],
    } : null;
    const trusted = Boolean(admission?.decision === 'trusted' || (admission?.attestation?.decision === 'trusted'));
    if (!trusted) blockers.push('runtime_admission_not_trusted');
    if (!this.workerRunner) blockers.push('worker_unavailable');
    if (this.workerRunner && this.config.isolation.backend !== null && this.workerRunner.isolationBackend !== this.config.isolation.backend) blockers.push('isolation_backend_mismatch');
    const workerExecution = Boolean(trusted && this.workerRunner && blockers.length === 0) ? 'available' : 'unavailable';
    const gateBlockers = [...executionBlockers(this.config)];
    if (!trusted) gateBlockers.push('runtime_admission_not_trusted');
    if (!this.freshGateRunner) gateBlockers.push('fresh_gate_unavailable');
    else if (this.config.isolation.backend === null || this.freshGateRunner.isolationBackend !== this.config.isolation.backend) gateBlockers.push('isolation_backend_mismatch');
    if (gateBlockers.length) blockers.push(...gateBlockers);
    const freshGate = Boolean(gateBlockers.length === 0
      && this.config.repositories.some((repo) => repo.allowedCommands.length > 0 && repo.allowedCommands.every((id) => repo.commands?.[id]))) ? 'available' : 'unavailable';
    const enabled = this.config.enabled === true;
    const githubWrites = this.github && enabled ? 'available-with-maintainer-approval' : 'unavailable';
    const githubReviews = this.github && enabled && typeof this.github.submitReview === 'function' ? 'available-with-maintainer-approval-and-fresh-gate' : 'unavailable';
    const mergeAfterApproval = this.github && enabled && typeof this.github.merge === 'function' ? 'available-with-fresh-gate-independent-review-and-maintainer-approval' : 'unavailable';
    const rollbackAfterApproval = this.github && enabled && typeof this.github.createRevertPr === 'function' ? 'available-with-maintainer-approval' : 'unavailable';
    const autoClose = this.github && enabled && typeof this.github.closeIssue === 'function' && this.config.publish.autoClose ? 'available-with-preapproval-and-confirmed-merge' : 'unavailable';
    return {
      admission: admission ?? { decision: 'not-attested', reasons: ['runtime_not_attested'] },
      trusted,
      workerExecution,
      freshGate,
      internalApproval: 'unavailable', internalSandbox: 'unavailable',
      githubWrites,
      blockers: [...new Set(blockers)],
      scheduler: { autoClaim: this.config.scheduler.autoClaim, running: Boolean(this.schedulerTimer), polling: this.config.scheduler.autoClaim || this.config.issueIntake.enabled },
      capabilities: {
        workerExecution,
        freshGate,
        githubWrites,
        githubReviews,
        autoMerge: 'unavailable',
        mergeAfterApproval,
        rollbackAfterApproval,
        autoClose,
      },
    };
  }

  createTask({ repoId, issueNumber, title, body = '', actor = 'maintainer', allowedCommands, filePolicy } = {}) {
    assertHumanActor(actor);
    assert(this.trustedActors === null || this.trustedActors.has(actor), 'actor_not_trusted', 'actor is not in the controller trusted actor list');
    const repo = this.config.repositories.find((item) => item.id === repoId);
    assert(repo, 'repository_not_configured', `repository ${repoId} is not explicitly configured`);
    assert(Number.isInteger(issueNumber) && issueNumber > 0, 'invalid_issue', 'issueNumber must be a positive integer');
    assert(typeof title === 'string' && title.trim().length > 0 && title.length <= 200, 'invalid_title', 'title is required (max 200 characters)');
    const taskId = `t-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'task';
    const at = this.now();
    const config = this.config;
    const issueTextIsData = String(body); // Issue/comment text is never parsed as an approval or command.
    const task = {
      taskId, repoId, issueNumber, title: title.trim(), state: 'planned', baseBranch: repo.baseBranch, branch: `dga/${taskId}/${slug}`,
      policyRevision: 'policy-v1', configRevision: configRevision(config), maxAttempts: config.runner.maxAttempts,
      workerRange: {
        repoId, baseBranch: repo.baseBranch, workspace: 'source-only-export', gitMetadata: false, network: 'deny',
        workspaceDir: repo.workspaceDir, issueBody: issueTextIsData.slice(0, 20000), runnerKind: config.runner.kind, profile: config.runner.profile,
        credentials: 'none', privateHome: true, allowedCommands: allowedCommands ?? repo.allowedCommands, filePolicy: filePolicy ?? repo.filePolicy,
        maxWallMs: Math.min(config.runner.timeoutMs, config.budget.maxRunMs), maxAttempts: config.runner.maxAttempts, maxCost: config.budget.maxCost,
      }, createdAt: at, updatedAt: at,
    };
    this.ledger.transaction(() => {
      this.ledger.insertTask(task);
      this.ledger.event(taskId, 'task_created', actor, { repoId, issueNumber, title: task.title, issueBodyStoredAsData: issueTextIsData.length > 0 });
    });
    return this.getTask(taskId);
  }
  getTask(taskId) {
    const task = this.ledger.getTask(taskId);
    assert(task, 'task_not_found', `task not found: ${taskId}`);
    const effects = this.ledger.listEffects(taskId);
    return { ...task, issueClosed: task.state === 'closed' || effects.some((effect) => effect.type === 'close_issue' && effect.status === 'succeeded'), attempts: this.ledger.listAttempts(taskId), approvals: this.ledger.listApprovals(taskId), checks: this.ledger.listChecks(taskId), reviews: this.ledger.listReviews(taskId), effects, events: this.ledger.events(taskId, 200) };
  }
  listTasks() { return this.ledger.listTasks(); }
  dashboard() {
    const tasks = this.listTasks().map((task) => {
      const fresh = this.ledger.getTask(task.taskId);
      const approvals = this.ledger.listApprovals(task.taskId);
      const effects = this.ledger.listEffects(task.taskId);
      return { ...fresh, issueClosed: task.state === 'closed' || effects.some((effect) => effect.type === 'close_issue' && effect.status === 'succeeded'), approvals, approvalsPending: approvals.filter((a) => !a.consumedAt).length, effects, checks: this.ledger.listChecks(task.taskId), reviews: this.ledger.listReviews(task.taskId), attempts: this.ledger.listAttempts(task.taskId), events: this.ledger.events(task.taskId, 60) };
    });
    const byState = {};
    for (const key of ['planned','awaiting_approval','queued','running','candidate_ready','pushed','pr_open','changes_required','changes_requested','reconciling','blocked','failed','done','merged','closed','cancelled','rollback_pr_open']) byState[key] = tasks.filter((t) => t.state === key).length;
    return {
      generatedAt: this.now(), persistence: this.ledger.dbPath === ':memory:' ? 'in-memory' : 'sqlite', config: this.currentConfigSnapshot(), runtime: this.runtimeSnapshot(), counts: byState,
      workerRangeDefaults: {
        workspace: 'source-only-export', gitMetadata: false, network: this.config.isolation.network, credentials: 'none',
        maxWallMs: Math.min(this.config.runner.timeoutMs, this.config.budget.maxRunMs), maxAttempts: this.config.runner.maxAttempts,
        maxCost: this.config.budget.maxCost, scheduler: this.config.scheduler,
      },
      repositories: this.config.repositories,
      issueIntake: this.issueIntakeSnapshot(), issueInbox: this.ledger.listIssueInbox(),
      tasks, pendingApprovals: tasks.flatMap((task) => this.ledger.listApprovals(task.taskId).filter((a) => !a.consumedAt).map((a) => ({ ...a, title: task.title, state: task.state }))),
      recentEvents: this.ledger.events(null, 100),
      ui: { actions: ['create_task', 'sync_issues', 'accept_issue', 'dismiss_issue', 'approve', 'reject', 'execute_approval', 'retry', 'cancel', 'confirm_stopped', 'rollback', 'submit_review', 'close_issue'], csrfRequired: true },
    };
  }

  _log(taskId, type, actor, payload) { this.ledger.event(taskId, type, actor, payload, this.now()); }
  _guardConfig(task) {
    assert(task.configRevision === configRevision(this.config), 'config_changed', 'task was created under an older configuration; create a new task or explicitly re-plan');
  }

  /** Create a pending immutable approval intent. Does NOT perform any side effect. */
  requestApproval({ taskId, action, actor, title = null, body = '', mergeMethod = 'merge', verdict = null, ttlMs = 3600000 } = {}) {
    action = action === 'create-pr' ? 'create_pr' : action;
    const who = assertHumanActor(actor);
    assert(this.trustedActors === null || this.trustedActors.has(who), 'actor_not_trusted', 'actor is not in the controller trusted actor list');
    assert(ACTIONS.includes(action), 'invalid_action', `action must be one of ${ACTIONS.join(', ')}`);
    let task = this.ledger.getTask(taskId);
    assert(task, 'task_not_found', `task not found: ${taskId}`);
    assert(task.state !== 'cancelled', 'task_cancelled', 'cancelled task cannot be approved');
    assert(STATE[action].includes(task.state), 'invalid_transition', `cannot request ${action} from state ${task.state}`);
    this._guardConfig(task);
    if (action === 'merge') {
      assert(task.state === 'pr_open', 'invalid_transition', 'merge requires an open PR');
      assert(task.candidateSha && task.branch && task.prNumber, 'missing_pr', 'task has no PR');
    }
    if (action === 'submit_review') {
      assert(task.prNumber && task.candidateSha && task.branch, 'missing_pr', 'GitHub review requires an existing PR');
      assert(verdict === null || ['approve', 'request_changes'].includes(verdict), 'invalid_review_verdict', 'review verdict must be approve or request_changes');
      if ((verdict ?? 'approve') === 'approve') {
        assert(this._authoritativeGate(task), 'fresh_gate_required', 'an authoritative fresh gate is required before submitting an approving GitHub review');
        assert(this._approvedReview(task), 'review_approval_required', 'an independent approving review is required before submitting an approving GitHub review');
      }
    }
    if (action === 'close_issue') {
      assert(['done', 'merged', 'pr_open'].includes(task.state), 'close_issue_not_ready', 'issue close requires a merged task or an open PR eligible for pre-approval');
      assert(Number.isInteger(task.issueNumber) && task.issueNumber > 0, 'invalid_issue', 'task has no issue number');
      if (!['done', 'merged'].includes(task.state)) {
        assert(this.config.publish.autoClose === true, 'auto_close_disabled', 'pre-merge close approval requires publish.autoClose=true');
        assert(task.state === 'pr_open', 'invalid_transition', 'pre-merge close approval requires an open PR');
        assert(this._authoritativeGate(task), 'fresh_gate_required', 'an authoritative fresh gate is required before pre-approving issue close');
        assert(this._approvedReview(task), 'review_approval_required', 'an independent approving review is required before pre-approving issue close');
      }
    }
    if (action === 'push' || action === 'create_pr') {
      assert(task.candidateSha, 'candidate_sha_required', 'push and PR require a frozen candidate');
      assert(isAllowedBranch(task.branch, task.taskId, task.baseBranch), 'invalid_branch', 'candidate branch is outside the controller namespace');
    }
    if (action === 'rollback') {
      assert(task.mergeSha, 'merge_sha_required', 'merge commit SHA is required for rollback');
      task = { ...task, branch: `dga/${task.taskId}/rollback-${task.mergeSha.slice(0, 8)}` };
    }
    const repo = this.config.repositories.find((r) => r.id === task.repoId);
    assert(repo, 'repository_not_configured', 'repository is no longer configured');
    const runtime = this.runtimeSnapshot();
    const approvalId = `ap-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const built = buildIntent(action, {
      taskId, repoId: task.repoId, fullName: repo.fullName, baseBranch: task.baseBranch, baseSha: task.baseSha,
      candidateSha: task.candidateSha, mergeSha: task.mergeSha ?? null, policyRevision: task.policyRevision,
      configRevision: task.configRevision, runtimeMode: task.runtimeMode ?? (action === 'run' ? this.config.runtime.mode : null),
      runtimeFingerprint: task.runtimeFingerprint ?? (action === 'run' && runtime.admission?.fingerprint ? runtime.admission.fingerprint : null),
      isolationRevision: task.isolationRevision ?? (action === 'run' ? runtime.admission?.isolationRevision ?? null : null), branch: action === 'run' ? null : task.branch,
      title: action === 'create_pr' ? (title ?? task.title) : title, body, mergeMethod, maxAttempts: action === 'run' ? Math.min(task.maxAttempts, this.config.runner.maxAttempts) : null, ttlMs,
      verdict: action === 'submit_review' ? (verdict ?? 'approve') : null,
      issueNumber: action === 'close_issue' ? task.issueNumber : null,
    }, this.now());
    return this.ledger.transaction(() => {
      const approval = this.ledger.insertApproval({ approvalId, actor: who, action, taskId, ...built, createdAt: built.intent.createdAt, expiresAt: built.intent.expiresAt });
      if (action === 'run' && task.state !== 'awaiting_approval') {
        this.ledger.updateTask(taskId, task.revision, { state: 'awaiting_approval', blockedReason: null, updatedAt: this.now() });
      }
      this._log(taskId, 'approval_requested', who, { approvalId, action, intentHash: built.intentHash });
      return approval;
    });
  }

  rejectApproval({ approvalId, actor = 'maintainer', reason = 'rejected by maintainer' } = {}) {
    const who = assertHumanActor(actor);
    const approval = this.ledger.getApproval(approvalId);
    assert(approval, 'approval_not_found', 'approval not found');
    assert(!approval.consumedAt, 'approval_already_consumed', 'approval is no longer pending');
    this.ledger.revokeApproval(approvalId, approval.revision);
    const task = this.ledger.getTask(approval.taskId);
    if (approval.action === 'run' && task.state === 'awaiting_approval') this.ledger.updateTask(task.taskId, task.revision, { state: 'planned', updatedAt: this.now() });
    this._log(approval.taskId, 'approval_rejected', who, { approvalId, reason: String(reason).slice(0, 500) });
    return this.getTask(approval.taskId);
  }

  _approvalFor(taskId, approvalId) {
    const approval = this.ledger.getApproval(approvalId);
    assert(approval && approval.taskId === taskId, 'approval_not_found', 'approval does not belong to this task');
    return approval;
  }
  _expected(task, repo) {
    return {
      taskId: task.taskId, repoId: task.repoId, fullName: repo.fullName, baseBranch: task.baseBranch, baseSha: task.baseSha ?? null,
      candidateSha: task.candidateSha ?? null, mergeSha: task.mergeSha ?? null, policyRevision: task.policyRevision,
      configRevision: task.configRevision, runtimeMode: task.runtimeMode ?? null, runtimeFingerprint: task.runtimeFingerprint ?? null,
      isolationRevision: task.isolationRevision ?? null, branch: task.branch ?? null,
    };
  }
  _authoritativeGate(task) {
    const repo = this.config.repositories.find((r) => r.id === task.repoId);
    const allowed = repo?.allowedCommands ?? [];
    const checks = this.ledger.listChecks(task.taskId)
      .filter((c) => c.authoritative && c.candidateSha === task.candidateSha && c.source === 'controller-fresh-gate');
    return allowed.length > 0 && allowed.every((commandId) => checks.find((c) => c.commandId === commandId)?.status === 'passed');
  }
  _approvedReview(task) {
    return this.ledger.listReviews(task.taskId).some((r) => r.candidateSha === task.candidateSha && r.verdict === 'approved' && r.reviewer !== 'developer');
  }

  /** Consume approval and perform exactly one side effect (or enqueue one run). */
  async executeApproval({ taskId, approvalId, actor } = {}) {
    const approval = this._approvalFor(taskId, approvalId);
    const who = actor === undefined ? approval.actor : assertHumanActor(actor);
    assert(who === approval.actor, 'approval_actor_mismatch', 'only the approving maintainer may execute this approval');
    let task = this.ledger.getTask(taskId);
    assert(task, 'task_not_found', 'task not found');
    assert(STATE[approval.action].includes(task.state), 'invalid_transition', `cannot execute ${approval.action} from state ${task.state}`);
    this._guardConfig(task);
    let expectedTask = task;
    const repo = this.config.repositories.find((r) => r.id === task.repoId);
    assert(repo, 'repository_not_configured', 'repository is not configured');
    if (approval.action === 'rollback') expectedTask = { ...task, branch: approval.branch ?? null };
    const expected = this._expected(expectedTask, repo);
    // A run approval is bound to runtime identity at execution time by the explicit
    // checks below; before the first run the task has no frozen runtime fields.
    if (approval.action === 'run') {
      delete expected.runtimeMode; delete expected.runtimeFingerprint; delete expected.isolationRevision; delete expected.branch;
    }
    // A close approval may be granted while the PR is still open, before the merge
    // commit exists. It stays bound to the candidate, branch and issue; execution
    // below independently requires the verified merge SHA and matching remote PR.
    if (approval.action === 'close_issue' && approval.mergeSha === null) delete expected.mergeSha;
    const mismatch = approvalMatches(approval, expected);
    assert(!mismatch, mismatch ?? 'approval_mismatch', `approval no longer matches current task scope: ${mismatch}`);
    if (approval.action === 'run') {
      const runtime = this.runtimeSnapshot();
      assert(runtime.admission?.decision === 'trusted' || runtime.admission?.attestation?.decision === 'trusted', 'runtime_not_trusted', `runtime admission is not trusted (${(runtime.blockers || []).join(', ')})`);
      assert(runtime.admission?.fingerprint === approval.runtimeFingerprint || runtime.admission?.attestation?.fingerprint === approval.runtimeFingerprint, 'runtime_fingerprint_changed', 'runtime fingerprint changed since approval');
      assert(runtime.admission?.isolationRevision === approval.isolationRevision || runtime.admission?.attestation?.isolationRevision === approval.isolationRevision, 'isolation_revision_changed', 'isolation revision changed since approval');
      assert(this.workerRunner, 'worker_unavailable', 'no admitted worker runner is configured');
      const blockers = executionBlockers(this.config);
      assert(blockers.length === 0, blockers[0], `execution blocked: ${blockers.join(', ')}`);
      assert(this.workerRunner.isolationBackend === this.config.isolation.backend, 'isolation_backend_mismatch', 'configured isolation backend does not match the admitted worker implementation');
      return this.ledger.transaction(() => {
        this.consume(approval, approval.maxAttempts ?? 1);
        const next = this.ledger.updateTask(taskId, task.revision, {
          state: 'queued', blockedReason: null, maxAttempts: approval.maxAttempts ?? 1,
          runtimeMode: approval.runtimeMode, runtimeFingerprint: approval.runtimeFingerprint, isolationRevision: approval.isolationRevision,
          workerRange: { ...task.workerRange, approvalId: approval.approvalId }, updatedAt: this.now(),
        });
        this._log(taskId, 'run_approved', who, { approvalId });
        return next;
      });
    }
    // All GitHub writes go through an idempotent effect keyed by the immutable intent hash.
    assert(this.github, 'github_unavailable', 'GitHub adapter is not configured');
    assert(this.config.enabled, 'config_disabled', 'plugin execution is disabled in configuration');
    if (approval.action !== 'push') {
      assert(task.candidateSha === approval.candidateSha, 'candidate_changed', 'candidate changed since approval');
    }
    if (approval.action === 'merge') {
      assert(this._authoritativeGate(task), 'fresh_gate_required', 'an authoritative controller fresh gate passed for this candidate is required');
      assert(this._approvedReview(task), 'review_approval_required', 'an independent approving review for this candidate is required');
      assert(approval.mergeMethod === 'merge' || approval.mergeMethod === 'squash' || approval.mergeMethod === 'rebase', 'invalid_merge_method', 'invalid merge method');
    }
    if (approval.action === 'create_pr') {
      assert(this._authoritativeGate(task), 'fresh_gate_required', 'an authoritative controller fresh gate passed for this candidate is required before opening a PR');
      assert(this._approvedReview(task), 'review_approval_required', 'an independent approving review is required before opening a PR');
    }
    if (approval.action === 'submit_review' && approval.verdict === 'approve') {
      assert(this._authoritativeGate(task), 'fresh_gate_required', 'an authoritative controller fresh gate passed for this candidate is required before submitting an approving review');
      assert(this._approvedReview(task), 'review_approval_required', 'an independent approving review is required before submitting an approving review');
    }
    if (approval.action === 'close_issue') {
      assert(['done', 'merged'].includes(task.state), 'close_requires_merged_task', 'the issue can only be closed after the controller observes the approved merge');
      assert(approval.issueNumber === task.issueNumber, 'issue_number_mismatch', 'close approval does not match the task issue');
      assert(task.mergeSha, 'merge_sha_required', 'the controller has no verified merge commit for this task');
    }
    const preEffectState = task.state;
    const key = uniqueEffectKey(approval);
    let effect = this.ledger.getEffect(key);
    if (effect?.status === 'succeeded') return { task: this.getTask(taskId), effect, replayed: true };
    assert(!effect || effect.status === 'failed_known', 'effect_state_unknown', 'a previous attempt of this effect has unknown outcome; reconcile before retrying');
    const built = { intentJson: approval.intentJson, intentHash: approval.intentHash };
    this.ledger.transaction(() => {
      this.consume(approval, 1);
      if (!effect) this.ledger.createEffect(key, taskId, approval.action, approval.intentHash, this.now());
      this.ledger.updateEffect(key, 'calling', { receipt: { previousState: preEffectState } });
      const nextState = { push: 'publishing_push', create_pr: 'publishing_pr', submit_review: 'publishing_review', merge: 'publishing_merge', close_issue: 'publishing_close', rollback: 'publishing_rollback' }[approval.action];
      this.ledger.updateTask(taskId, task.revision, { state: nextState, updatedAt: this.now() });
      this._log(taskId, 'effect_started', who, { effectKey: key, action: approval.action, intentHash: approval.intentHash });
    });
    task = this.ledger.getTask(taskId);
    let mutationDispatched = false;
    try {
      let receipt;
      if (approval.action === 'push') {
        mutationDispatched = true;
        receipt = await this.github.push({ fullName: repo.fullName, workspaceDir: repo.workspaceDir, branch: approval.branch, candidateSha: approval.candidateSha, baseSha: task.baseSha });
        assert(receipt && receipt.sha === approval.candidateSha, 'push_receipt_mismatch', 'remote push receipt does not match approved SHA');
        this.ledger.updateEffect(key, 'succeeded', { receipt });
        this.ledger.updateTask(taskId, task.revision, { state: 'pushed', prUrl: null, updatedAt: this.now() });
      } else if (approval.action === 'create_pr') {
        mutationDispatched = true;
        receipt = await this.github.createPr({ fullName: repo.fullName, base: approval.baseBranch, head: approval.branch, candidateSha: approval.candidateSha, title: approval.title, body: approval.body });
        assert(receipt && Number.isInteger(receipt.number) && receipt.number > 0, 'pr_receipt_invalid', 'GitHub did not return a PR number');
        this.ledger.updateEffect(key, 'succeeded', { receipt, remoteId: String(receipt.number) });
        this.ledger.updateTask(taskId, task.revision, { state: 'pr_open', prNumber: receipt.number, prUrl: receipt.url ?? null, updatedAt: this.now() });
      } else if (approval.action === 'merge') {
        const pr = await this.github.getPr({ fullName: repo.fullName, number: task.prNumber });
        assert(pr && pr.state === 'OPEN', 'pr_not_open', 'PR is not open');
        assert(pr.headRefOid === approval.candidateSha, 'pr_head_changed', 'PR head differs from the approved candidate SHA');
        assert(pr.baseRefName === approval.baseBranch, 'pr_base_changed', 'PR base differs from approved base branch');
        mutationDispatched = true;
        receipt = await this.github.merge({ fullName: repo.fullName, number: task.prNumber, method: approval.mergeMethod, expectedHeadOid: approval.candidateSha });
        assert(receipt && typeof receipt.merged === 'boolean', 'merge_receipt_invalid', 'GitHub did not return a merge result');
        if (!receipt.merged) throw new DgaError('merge_rejected', `GitHub refused merge: ${receipt.message ?? 'not merged'}`);
        assert(/^[a-f0-9]{40}$/.test(receipt.sha ?? ''), 'merge_receipt_invalid', 'GitHub did not return the merge commit SHA');
        this.ledger.updateEffect(key, 'succeeded', { receipt, remoteId: String(task.prNumber) });
        this.ledger.updateTask(taskId, task.revision, { state: 'done', mergeSha: receipt.sha, updatedAt: this.now() });
      } else if (approval.action === 'submit_review') {
        assert(typeof this.github.submitReview === 'function', 'github_review_unavailable', 'the configured GitHub adapter does not support submitting reviews');
        const pr = await this.github.getPr({ fullName: repo.fullName, number: task.prNumber });
        assert(pr && pr.state === 'OPEN', 'pr_not_open', 'PR is not open');
        assert(pr.headRefOid === approval.candidateSha, 'pr_head_changed', 'PR head differs from the approved candidate SHA');
        assert(pr.baseRefName === approval.baseBranch, 'pr_base_changed', 'PR base differs from the approved base branch');
        mutationDispatched = true;
        receipt = await this.github.submitReview({ fullName: repo.fullName, number: task.prNumber, commitOid: approval.candidateSha, event: approval.verdict === 'request_changes' ? 'REQUEST_CHANGES' : 'APPROVE', body: approval.body });
        assert(receipt && Number.isInteger(receipt.reviewId) && receipt.commitOid === approval.candidateSha, 'review_receipt_mismatch', 'GitHub review receipt does not match the approved candidate SHA');
        this.ledger.updateEffect(key, 'succeeded', { receipt, remoteId: String(receipt.reviewId) });
        const nextState = approval.verdict === 'request_changes' ? 'changes_requested' : (preEffectState === 'changes_requested' ? 'pr_open' : preEffectState);
        this.ledger.updateTask(taskId, task.revision, { state: nextState, updatedAt: this.now() });
      } else if (approval.action === 'close_issue') {
        assert(typeof this.github.closeIssue === 'function', 'github_close_unavailable', 'the configured GitHub adapter does not support closing issues');
        const pr = await this.github.getPr({ fullName: repo.fullName, number: task.prNumber });
        assert(pr && pr.state === 'MERGED' && pr.mergeCommitOid === task.mergeSha, 'merge_not_confirmed', 'the authoritative PR state does not confirm the recorded merge commit');
        mutationDispatched = true;
        receipt = await this.github.closeIssue({ fullName: repo.fullName, issueNumber: task.issueNumber });
        assert(receipt && receipt.closed === true && receipt.issueNumber === task.issueNumber, 'close_receipt_invalid', 'GitHub did not confirm that the approved issue was closed');
        this.ledger.updateEffect(key, 'succeeded', { receipt, remoteId: String(task.issueNumber) });
        this.ledger.updateTask(taskId, task.revision, { state: 'closed', updatedAt: this.now() });
      } else if (approval.action === 'rollback') {
        mutationDispatched = true;
        receipt = await this.github.createRevertPr({ fullName: repo.fullName, workspaceDir: repo.workspaceDir, mergeSha: approval.mergeSha, baseBranch: approval.baseBranch, branch: approval.branch, title: `Revert: ${task.title}` });
        assert(receipt && receipt.branch === approval.branch && Number.isInteger(receipt.number), 'revert_receipt_invalid', 'GitHub did not return a revert PR');
        this.ledger.updateEffect(key, 'succeeded', { receipt, remoteId: String(receipt.number) });
        this.ledger.updateTask(taskId, task.revision, { state: 'rollback_pr_open', branch: approval.branch, prNumber: receipt.number, prUrl: receipt.url ?? null, updatedAt: this.now() });
      }
      this._log(taskId, 'effect_succeeded', approval.actor, { effectKey: key, action: approval.action, receipt });
      if (approval.action === 'merge') {
        let autoClose = null;
        let autoCloseError = null;
        if (this.config.publish.autoClose === true) {
          const pendingClose = this.ledger.listApprovals(taskId).find((candidate) => candidate.action === 'close_issue'
            && !candidate.consumedAt && Date.parse(candidate.expiresAt) > this.clock().getTime() && candidate.actor === approval.actor
            && candidate.issueNumber === task.issueNumber && candidate.candidateSha === approval.candidateSha
            && candidate.branch === task.branch);
          if (pendingClose) {
            try {
              const closed = await this.executeApproval({ taskId, approvalId: pendingClose.approvalId, actor: approval.actor });
              autoClose = closed;
            } catch (error) {
              autoCloseError = { code: error.code ?? 'error', message: error.message };
            }
          }
        }
        const result = { task: this.getTask(taskId), effect: this.ledger.getEffect(key), replayed: false };
        if (autoClose) result.autoClose = autoClose;
        if (autoCloseError) result.autoCloseError = autoCloseError;
        return result;
      }
      return { task: this.getTask(taskId), effect: this.ledger.getEffect(key), replayed: false };
    } catch (error) {
      const current = this.ledger.getTask(taskId);
      // Only errors proven to have happened before the remote mutation was
      // dispatched (or an explicit remote rejection) are known failures.
      // Anything after dispatch is re-read from GitHub during reconciliation.
      const knownRejections = new Set(['merge_rejected', 'pr_not_open', 'pr_head_changed', 'pr_base_changed', 'merge_not_confirmed',
        'github_review_unavailable', 'github_close_unavailable', 'invalid_merge_method', 'invalid_review_event', 'candidate_changed']);
      if (error instanceof DgaError && (!mutationDispatched || knownRejections.has(error.code))) {
        this.ledger.updateEffect(key, 'failed_known', { receipt: { error: error.code, message: error.message, previousState: preEffectState } });
        this.ledger.updateTask(taskId, current.revision, { state: preEffectState, blockedReason: error.code, updatedAt: this.now() });
        this._log(taskId, 'effect_failed_known', approval.actor, { effectKey: key, action: approval.action, code: error.code, mutationDispatched });
      } else {
        // A launch/network failure after dispatch has an unknown remote outcome. Never blind-resend; require reconciliation.
        this.ledger.updateEffect(key, 'unknown', { receipt: { error: error.code ?? 'unknown', message: error.message, previousState: preEffectState } });
        this.ledger.updateTask(taskId, current.revision, { state: 'reconciling', blockedReason: 'effect_outcome_unknown', updatedAt: this.now() });
        this._log(taskId, 'effect_unknown', approval.actor, { effectKey: key, error: error.message, code: error.code ?? null });
      }
      throw error;
    }
  }
  consume(approval, maxUses = 1) { this.ledger.consumeApproval(approval.approvalId, approval.revision, maxUses); }

  /**
   * Record an observable command result. Authoritative fresh-gate results are
   * deliberately not accepted through this public input path: a caller could
   * otherwise type authoritative=true. They are written only by runFreshGate
   * after the controller-owned isolated runner returns.
   */
  recordCheck({ taskId, candidateSha, commandId, source = 'controller', authoritative = false, status, exitCode = null, evidence = null, actor = 'controller' } = {}) {
    const task = this.ledger.getTask(taskId);
    assert(task, 'task_not_found', 'task not found');
    assert(status === 'passed' || status === 'failed', 'invalid_check_status', 'check status must be passed or failed');
    assert(authoritative !== true && source !== 'controller-fresh-gate', 'authoritative_check_reserved', 'authoritative checks can only be produced by the controller fresh-gate runner');
    const fresh = false;
    const effectiveCandidate = candidateSha ?? task.candidateSha;
    assert(effectiveCandidate, 'candidate_sha_required', 'check requires a candidate SHA');
    assert(this.config.repositories.find((r) => r.id === task.repoId)?.allowedCommands.includes(commandId), 'command_not_approved', 'commandId is not allowed for this repository');
    const check = this.ledger.insertCheck({ taskId, candidateSha: effectiveCandidate, commandId, source, authoritative: fresh, status, exitCode, evidence });
    this._log(taskId, 'check_recorded', actor, { checkId: check.checkId, commandId, source, authoritative: fresh, status, candidateSha: effectiveCandidate });
    return check;
  }
  #insertAuthoritativeCheck(check) {
    return this.ledger.insertCheck({ ...check, source: 'controller-fresh-gate', authoritative: true });
  }
  /**
   * Execute the configured commands against the frozen candidate in a fresh
   * isolated worker tree. The caller only selects a task; it cannot supply
   * commands, checks or an authoritative result.
   */
  async runFreshGate({ taskId, actor, signal = null } = {}) {
    assertHumanActor(actor);
    assert(this.trustedActors === null || this.trustedActors.has(actor.trim()), 'actor_not_trusted', 'actor is not in the controller trusted actor list');
    assert(this.freshGateRunner, 'fresh_gate_unavailable', 'the controller has no fresh-gate runner for this runtime');
    assert(this.freshGateRunner.isolationBackend === this.config.isolation.backend, 'isolation_backend_mismatch', 'fresh-gate runner backend differs from the configured backend');
    const task = this.ledger.getTask(taskId);
    assert(task, 'task_not_found', 'task not found');
    assert(task.candidateSha, 'candidate_sha_required', 'fresh gate requires a frozen candidate');
    assert(['candidate_ready', 'pushed', 'pr_open', 'changes_required', 'changes_requested'].includes(task.state), 'invalid_transition', `cannot run a fresh gate from state ${task.state}`);
    this._guardConfig(task);
    const runtime = this.runtimeSnapshot();
    const admission = runtime.admission ?? {};
    assert(runtime.trusted && admission.decision === 'trusted', 'runtime_admission_not_trusted', 'fresh gate requires a trusted runtime admission');
    const expectedIsolation = admission.isolationRevision ?? null;
    assert(typeof expectedIsolation === 'string' && expectedIsolation.length > 0 && expectedIsolation !== 'unassigned', 'isolation_revision_unavailable', 'fresh gate requires an assigned isolation revision');
    assert(task.isolationRevision === expectedIsolation, 'isolation_revision_changed', 'task isolation revision differs from the currently admitted isolation revision');
    const repo = this.config.repositories.find((item) => item.id === task.repoId);
    assert(repo, 'repository_not_configured', 'repository is no longer configured');
    const allowedCommands = [...new Set(repo.allowedCommands ?? [])];
    assert(allowedCommands.length > 0 && allowedCommands.every((id) => repo.commands?.[id]), 'commands_not_configured', 'the repository has no complete fresh-gate command configuration');
    const attemptId = `fg-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const promise = this.freshGateRunner.runFreshGate({ task, signal, attemptId });
    this.gates.set(attemptId, promise);
    let result;
    try {
      result = await promise;
    } finally {
      this.gates.delete(attemptId);
    }
    assert(result && result.candidateSha === task.candidateSha && Array.isArray(result.checks) && Array.isArray(result.notRun)
      && result.isolationRevision === expectedIsolation, 'fresh_gate_result_invalid', 'fresh-gate runner returned no evidence for this candidate and admitted isolation revision');
    const current = this.ledger.getTask(taskId);
    assert(current && current.candidateSha === task.candidateSha && current.state !== 'cancelled', 'task_changed_during_fresh_gate', 'the task candidate changed or was cancelled while the fresh gate ran');
    const persisted = [];
    const seenCommands = new Set();
    for (const check of result.checks) {
      assert(check && typeof check === 'object' && allowedCommands.includes(check.commandId) && !seenCommands.has(check.commandId), 'fresh_gate_result_invalid', 'fresh-gate runner returned an unknown or duplicate command');
      assert(['passed', 'failed'].includes(check.status), 'invalid_check_status', 'fresh-gate check status must be passed or failed');
      assert(check.evidence && typeof check.evidence === 'object' && check.evidence.attemptId === attemptId, 'fresh_gate_result_invalid', 'fresh-gate check evidence is not bound to this gate attempt');
      if (check.status === 'passed') assert(check.evidence.isolationRevision === expectedIsolation, 'fresh_gate_isolation_mismatch', 'a passed check was not executed under the admitted isolation revision');
      seenCommands.add(check.commandId);
    }
    assert(result.stopEvidence && result.stopEvidence.stopped === true, 'fresh_gate_stop_unconfirmed', 'fresh-gate runner returned no confirmation that its isolated process stopped');
    assert(result.notRun.every((id) => allowedCommands.includes(id) && !seenCommands.has(id))
      && new Set(result.notRun).size === result.notRun.length, 'fresh_gate_result_invalid', 'fresh-gate runner reported an unknown or duplicated notRun command');
    assert(allowedCommands.every((id) => seenCommands.has(id) || result.notRun.includes(id)), 'fresh_gate_result_invalid', 'fresh-gate runner did not account for every allowed command');
    for (const check of result.checks) {
      const row = this.#insertAuthoritativeCheck({
        taskId, candidateSha: task.candidateSha, commandId: check.commandId,
        status: check.status, exitCode: Number.isInteger(check.exitCode) ? check.exitCode : null,
        evidence: { ...check.evidence, attemptId },
      });
      persisted.push(row);
      this._log(taskId, 'check_recorded', 'controller-fresh-gate', { checkId: row.checkId, commandId: row.commandId, source: row.source, authoritative: true, status: row.status, candidateSha: row.candidateSha });
    }
    const allPassed = result.notRun.length === 0 && seenCommands.size === allowedCommands.length
      && allowedCommands.every((id) => persisted.some((check) => check.commandId === id && check.status === 'passed'))
      && persisted.every((check) => check.status === 'passed');
    this._log(taskId, 'fresh_gate_completed', 'controller-fresh-gate', { attemptId, candidateSha: task.candidateSha, allPassed, checks: persisted.map((check) => ({ commandId: check.commandId, status: check.status })), notRun: result.notRun });
    return { taskId, candidateSha: task.candidateSha, attemptId, allPassed, checks: persisted, notRun: result.notRun, stopEvidence: result.stopEvidence, evidence: result.evidence };
  }
  recordReview({ taskId, candidateSha, reviewer, verdict, findings = '' } = {}) {
    const human = assertHumanActor(reviewer);
    assert(this.trustedActors === null || this.trustedActors.has(human), 'actor_not_trusted', 'reviewer is not in the controller trusted actor list');
    const task = this.ledger.getTask(taskId);
    assert(task, 'task_not_found', 'task not found');
    assert(human !== 'developer', 'reviewer_not_independent', 'developer cannot approve its own candidate');
    assert(verdict === 'approved' || verdict === 'changes_requested', 'invalid_review_verdict', 'verdict must be approved or changes_requested');
    const sha = candidateSha ?? task.candidateSha;
    assert(sha, 'candidate_sha_required', 'review requires a candidate SHA');
    const review = this.ledger.insertReview({ taskId, candidateSha: sha, reviewer: human, verdict, findings: String(findings).slice(0, 20000) });
    this._log(taskId, 'review_recorded', human, { reviewId: review.reviewId, verdict, candidateSha: sha });
    if (verdict === 'changes_requested' && ['pr_open', 'changes_requested'].includes(task.state)) this.ledger.updateTask(taskId, task.revision, { state: 'changes_requested', updatedAt: this.now() });
    else if (verdict === 'changes_requested' && ['candidate_ready', 'pushed', 'changes_required'].includes(task.state)) this.ledger.updateTask(taskId, task.revision, { state: 'changes_required', updatedAt: this.now() });
    return review;
  }

  /** Reconcile stale leases. Expiry never authorizes a restart by itself. */
  reconcileExpired(now = this.now()) {
    const count = this.ledger.reconcileExpiredLeases(now);
    if (count) this._log(null, 'lease_reconciled', 'scheduler', { count });
    return count;
  }
  confirmStopped({ taskId, actor = 'maintainer', stopped, evidence = null } = {}) {
    assertHumanActor(actor);
    const task = this.ledger.getTask(taskId);
    assert(task, 'task_not_found', 'task not found');
    assert(task.state === 'reconciling', 'invalid_transition', 'task is not reconciling');
    if (!stopped) {
      this._log(taskId, 'stop_unconfirmed', actor, { evidence });
      return this.getTask(taskId);
    }
    const next = task.attemptsUsed < task.maxAttempts && task.workerRange.approvalId ? 'queued' : 'failed';
    this.ledger.updateTask(taskId, task.revision, { state: next, stopConfirmed: true, leaseOwner: null, blockedReason: next === 'failed' ? 'max_attempts_exhausted' : null, updatedAt: this.now() });
    this._log(taskId, 'stop_confirmed', actor, { evidence, nextState: next });
    return this.getTask(taskId);
  }

  async tick() {
    const issuePoll = await this._maybePollIssues();
    this.reconcileExpired();
    const cfg = this.config;
    const runtime = this.runtimeSnapshot();
    const started = [];
    for (;;) {
      const task = this.ledger.claimNextQueued(this.ownerId, this.now(), cfg.scheduler.leaseMs, cfg.scheduler.maxConcurrent, cfg.scheduler.maxPerRepository, (candidate) => {
        if (candidate.configRevision !== configRevision(cfg)) return 'config_changed';
        if (!cfg.enabled) return 'config_disabled';
        if (!runtime.trusted) return 'runtime_admission_not_trusted';
        if (!this.workerRunner) return 'worker_unavailable';
        if (this.workerRunner.isolationBackend !== cfg.isolation.backend) return 'isolation_backend_mismatch';
        const extra = executionBlockers(cfg);
        if (extra.length) return extra[0];
        if (candidate.attemptsUsed >= candidate.maxAttempts) return 'max_attempts_exhausted';
        const approval = this.ledger.getApproval(candidate.workerRange.approvalId);
        if (!approval || approval.action !== 'run' || approval.consumedAt) return 'run_approval_missing_or_exhausted';
        const expected = { ...this._expected(candidate, cfg.repositories.find((r) => r.id === candidate.repoId)), runtimeMode: approval.runtimeMode, runtimeFingerprint: approval.runtimeFingerprint, isolationRevision: approval.isolationRevision };
        delete expected.branch;
        const mismatch = approvalMatches(approval, expected);
        if (mismatch) return mismatch;
        return null;
      });
      if (!task) break;
      started.push(this._run(task));
      if (started.length >= cfg.scheduler.maxConcurrent) break;
    }
    const settled = await Promise.allSettled(started);
    const retryScheduled = settled.some((result) => result.status === 'fulfilled' && result.value?.retry === true);
    if (retryScheduled && !this.closed) {
      const next = await this.tick();
      return { started: started.length + next.started, issuePoll };
    }
    return { started: started.length, issuePoll };
  }

  async _run(task) {
    const attemptId = `at-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const approvalId = task.workerRange.approvalId;
    const sequence = task.attemptsUsed;
    this.ledger.insertAttempt({ attemptId, taskId: task.taskId, role: 'developer', sequence, state: 'running', approvalId, startedAt: this.now() });
    this._log(task.taskId, 'attempt_started', 'scheduler', { attemptId, sequence });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort('worker_timeout'), task.workerRange.maxWallMs ?? this.config.runner.timeoutMs);
    timeout.unref?.();
    const leaseMs = this.config.scheduler.leaseMs;
    const heartbeat = setInterval(() => {
      try {
        this.ledger.heartbeat(task.taskId, this.ownerId, this.now(), leaseMs);
      } catch (error) {
        controller.abort(error.code === 'lease_lost' ? 'lease_lost' : 'heartbeat_failed');
      }
    }, Math.max(25, Math.min(this.config.scheduler.heartbeatMs, Math.floor(leaseMs / 3))));
    heartbeat.unref?.();
    let retryScheduled = false;
    const work = (async () => {
      try {
        const result = await this.workerRunner.run({ task, workerRange: task.workerRange, attemptId, signal: controller.signal });
        assert(result && typeof result === 'object', 'worker_result_invalid', 'worker returned no result');
        if (controller.signal.aborted && controller.signal.reason === 'cancelled') {
          const cancelled = new DgaError('task_cancelled', 'task was cancelled by the maintainer');
          cancelled.stopEvidence = result.stopEvidence ?? null;
          cancelled.evidence = result.evidence ?? null;
          throw cancelled;
        }
        if (!result.ok) {
          const failure = new DgaError(result.errorCode ?? 'worker_failed', result.message ?? 'worker did not produce a candidate');
          failure.stopEvidence = result.stopEvidence ?? null;
          failure.evidence = result.evidence ?? null;
          throw failure;
        }
        assert(/^[a-f0-9]{40}$/.test(result.candidateSha ?? ''), 'candidate_sha_invalid', 'worker returned an invalid candidate SHA');
        assert(result.stopEvidence?.stopped === true, 'worker_stop_unconfirmed', 'worker must be fully stopped before ingest');
        this.ledger.finishAttempt(attemptId, 'succeeded', { exitCode: result.exitCode ?? 0, evidence: result.evidence ?? null });
        const current = this.ledger.getTask(task.taskId);
        this.ledger.updateTask(task.taskId, current.revision, {
          state: 'candidate_ready', candidateSha: result.candidateSha, baseSha: result.baseSha ?? task.baseSha, leaseOwner: null, leaseExpiresAt: null,
          stopConfirmed: true, blockedReason: null, updatedAt: this.now(),
        });
        this._log(task.taskId, 'candidate_frozen', 'controller', { candidateSha: result.candidateSha, attemptId });
      } catch (error) {
        const code = error.code ?? 'worker_error';
        const evidence = {
          message: String(error.message).slice(0, 2000),
          stopEvidence: error.stopEvidence ?? null,
          worker: error.evidence ?? null,
        };
        this.ledger.finishAttempt(attemptId, 'failed', { errorCode: code, evidence });
        const current = this.ledger.getTask(task.taskId);
        const approval = this.ledger.getApproval(approvalId);
        if (code === 'task_cancelled' || controller.signal.reason === 'cancelled') {
          const stopped = error.stopEvidence?.stopped === true;
          this.ledger.transaction(() => {
            for (const pending of this.ledger.listApprovals(task.taskId)) if (!pending.consumedAt) this.ledger.revokeApproval(pending.approvalId, pending.revision);
            this.ledger.updateTask(task.taskId, current.revision, {
              state: stopped ? 'cancelled' : 'reconciling', leaseOwner: null, leaseExpiresAt: null,
              stopConfirmed: stopped, blockedReason: stopped ? null : 'worker_stop_unconfirmed', updatedAt: this.now(),
            });
            this._log(task.taskId, stopped ? 'task_cancelled' : 'stopped_unconfirmed', 'maintainer', { attemptId, stopEvidence: error.stopEvidence ?? null });
          });
          return { retry: false };
        }
        const stopped = error.stopEvidence?.stopped === true || current.stopConfirmed === true;
        const canRetry = (code === 'worker_failed' || code === 'worker_error') && stopped && !controller.signal.aborted && current.attemptsUsed < current.maxAttempts && approval && !approval.consumedAt;
        this.ledger.updateTask(task.taskId, current.revision, {
          state: canRetry ? 'queued' : 'failed', leaseOwner: null, leaseExpiresAt: null,
          blockedReason: canRetry ? 'retry_pending' : code, stopConfirmed: stopped, updatedAt: this.now(),
        });
        this._log(task.taskId, canRetry ? 'retry_scheduled' : 'attempt_failed', 'scheduler', { attemptId, code, message: String(error.message).slice(0, 1000) });
        retryScheduled = Boolean(canRetry);
      } finally {
        clearTimeout(timeout);
        clearInterval(heartbeat);
        this.active.delete(task.taskId);
      }
      return { retry: retryScheduled };
    })();
    this.active.set(task.taskId, { promise: work, abort: () => controller.abort('cancelled') });
    return work;
  }

  /** Human-initiated retry. Requires a fresh approval request; never bypasses the state machine. */
  retryTask({ taskId, actor = 'maintainer' } = {}) {
    assertHumanActor(actor);
    const task = this.ledger.getTask(taskId);
    assert(task, 'task_not_found', 'task not found');
    assert(['failed', 'blocked', 'changes_required'].includes(task.state), 'invalid_transition', `cannot retry from state ${task.state}`);
    assert(task.attemptsUsed < task.maxAttempts, 'max_attempts_exhausted', `attempt budget exhausted (${task.attemptsUsed}/${task.maxAttempts}); create a new approval after manual review`);
    const next = this.ledger.updateTask(taskId, task.revision, { state: 'planned', blockedReason: null, updatedAt: this.now() });
    this._log(taskId, 'retry_requested', actor, { attemptsUsed: task.attemptsUsed, maxAttempts: task.maxAttempts });
    return next;
  }
  cancelTask({ taskId, actor = 'maintainer' } = {}) {
    assertHumanActor(actor);
    const task = this.ledger.getTask(taskId);
    assert(task, 'task_not_found', 'task not found');
    assert(!['done', 'cancelled'].includes(task.state), 'invalid_transition', 'task is already terminal');
    if (task.state === 'running') {
      // Signal only; the task becomes cancelled after the worker confirms it stopped. Otherwise evidence would be lost.
      this.active.get(taskId)?.abort?.();
      this._log(taskId, 'cancel_requested', actor, { note: 'waiting for worker stop evidence' });
      return this.getTask(taskId);
    }
    this.ledger.transaction(() => {
      for (const approval of this.ledger.listApprovals(taskId)) if (!approval.consumedAt) this.ledger.revokeApproval(approval.approvalId, approval.revision);
      this.ledger.updateTask(taskId, task.revision, { state: 'cancelled', blockedReason: null, leaseOwner: null, updatedAt: this.now() });
      this._log(taskId, 'task_cancelled', actor, {});
    });
    return this.getTask(taskId);
  }
  async #inspectRemoteEffect({ task, effect, approval, repo }) {
    const github = this.github;
    const requireRead = (name) => assert(github && typeof github[name] === 'function', 'reconcile_unavailable', `the configured GitHub adapter has no ${name} read for authoritative reconciliation`);
    const fullName = repo.fullName;
    if (effect.type === 'push') {
      requireRead('getBranch');
      const branch = await github.getBranch({ fullName, branch: approval.branch });
      if (branch?.sha === approval.candidateSha) return { outcome: 'succeeded', receipt: { sha: branch.sha, branch: approval.branch, remote: 'origin', authoritative: true } };
      return { outcome: 'failed_known', receipt: { branch: approval.branch, remoteSha: branch?.sha ?? null, authoritative: true } };
    }
    if (effect.type === 'create_pr') {
      if (Number.isInteger(task.prNumber)) {
        requireRead('getPr');
        const pr = await github.getPr({ fullName, number: task.prNumber });
        if (pr && pr.headRefOid === approval.candidateSha && pr.baseRefName === approval.baseBranch && ['OPEN', 'MERGED'].includes(pr.state)) {
          return { outcome: 'succeeded', receipt: { number: pr.number, url: pr.url ?? null, state: pr.state, authoritative: true } };
        }
        throw new DgaError('reconcile_inconclusive', 'the recorded pull request does not match the approved head and base', { pr: pr ? { number: pr.number, state: pr.state, headRefOid: pr.headRefOid, baseRefName: pr.baseRefName } : null });
      }
      requireRead('findPr');
      const matches = (await github.findPr({ fullName, head: approval.branch, base: approval.baseBranch }))
        .filter((pr) => pr.headRefName === approval.branch && pr.baseRefName === approval.baseBranch && pr.headRefOid === approval.candidateSha);
      if (matches.length > 1) throw new DgaError('reconcile_inconclusive', 'multiple pull requests match the approved candidate branch');
      if (matches.length === 1) return { outcome: 'succeeded', receipt: { number: matches[0].number, url: matches[0].url ?? null, state: matches[0].state, authoritative: true } };
      return { outcome: 'failed_known', receipt: { branch: approval.branch, matches: 0, authoritative: true } };
    }
    if (effect.type === 'merge') {
      requireRead('getPr');
      assert(Number.isInteger(task.prNumber), 'missing_pr', 'task has no PR number');
      const pr = await github.getPr({ fullName, number: task.prNumber });
      if (!pr) throw new DgaError('reconcile_inconclusive', 'GitHub returned no pull request');
      if (pr.state === 'OPEN') return { outcome: 'failed_known', receipt: { merged: false, state: pr.state, authoritative: true } };
      if (pr.state === 'MERGED' && pr.headRefOid === approval.candidateSha && pr.baseRefName === approval.baseBranch && /^[a-f0-9]{40}$/.test(pr.mergeCommitOid ?? '')) {
        return { outcome: 'succeeded', receipt: { merged: true, sha: pr.mergeCommitOid, state: pr.state, authoritative: true } };
      }
      throw new DgaError('reconcile_inconclusive', 'the PR is not open and its merged state does not prove the approved head and base were merged', { state: pr.state });
    }
    if (effect.type === 'submit_review') {
      requireRead('listReviews');
      assert(Number.isInteger(task.prNumber), 'missing_pr', 'task has no PR number');
      const reviews = await github.listReviews({ fullName, number: task.prNumber });
      const wanted = approval.verdict === 'request_changes' ? 'CHANGES_REQUESTED' : 'APPROVED';
      const threshold = Date.parse(approval.createdAt) - 60000;
      const match = reviews.filter((review) => review.commitOid === approval.candidateSha && review.state === wanted
        && review.body === (approval.body ?? '') && (!review.submittedAt || Date.parse(review.submittedAt) >= threshold));
      if (match.length > 1) throw new DgaError('reconcile_inconclusive', 'multiple GitHub reviews match the approved review intent');
      if (match.length === 1) return { outcome: 'succeeded', receipt: { reviewId: match[0].reviewId, commitOid: match[0].commitOid, state: match[0].state, authoritative: true } };
      return { outcome: 'failed_known', receipt: { matches: 0, authoritative: true } };
    }
    if (effect.type === 'close_issue') {
      requireRead('getIssue');
      const issue = await github.getIssue({ fullName, issueNumber: task.issueNumber });
      if (issue.state === 'CLOSED') return { outcome: 'succeeded', receipt: { closed: true, issueNumber: issue.issueNumber, state: issue.state, authoritative: true } };
      if (issue.state === 'OPEN') return { outcome: 'failed_known', receipt: { closed: false, issueNumber: issue.issueNumber, state: issue.state, authoritative: true } };
      throw new DgaError('reconcile_inconclusive', `unexpected issue state: ${issue.state}`);
    }
    if (effect.type === 'rollback') {
      requireRead('findPr');
      const matches = (await github.findPr({ fullName, head: approval.branch, base: approval.baseBranch }))
        .filter((pr) => pr.headRefName === approval.branch && pr.baseRefName === approval.baseBranch && ['OPEN', 'MERGED'].includes(pr.state));
      if (matches.length > 1) throw new DgaError('reconcile_inconclusive', 'multiple revert pull requests match the approved branch');
      if (matches.length === 1) return { outcome: 'succeeded', receipt: { branch: approval.branch, number: matches[0].number, url: matches[0].url ?? null, revertSha: matches[0].headRefOid ?? null, authoritative: true } };
      if (typeof github.getBranch === 'function') {
        const branch = await github.getBranch({ fullName, branch: approval.branch });
        if (branch) throw new DgaError('reconcile_inconclusive', 'the approved revert branch exists remotely without a pull request; it was not overwritten');
      }
      return { outcome: 'failed_known', receipt: { branch: approval.branch, matches: 0, authoritative: true } };
    }
    throw new DgaError('reconcile_effect_unsupported', `cannot reconcile unsupported effect type ${effect.type}`);
  }
  /**
   * Reconcile an uncertain effect ONLY from an authoritative GitHub read.
   * A caller-provided receipt or desired outcome never becomes evidence.
   */
  async reconcileEffect({ taskId, effectKey, actor, outcome = null } = {}) {
    const who = assertHumanActor(actor);
    assert(this.trustedActors === null || this.trustedActors.has(who), 'actor_not_trusted', 'actor is not in the controller trusted actor list');
    const task = this.ledger.getTask(taskId);
    assert(task, 'task_not_found', 'task not found');
    const effect = this.ledger.getEffect(effectKey);
    assert(effect && effect.taskId === taskId, 'effect_not_found', 'effect not found');
    assert(effect.status === 'unknown', 'effect_not_unknown', 'effect does not need reconciliation');
    const approval = this.ledger.listApprovals(taskId).find((candidate) => candidate.intentHash === effect.intentHash) ?? null;
    assert(approval, 'approval_not_found', 'the approval bound to this effect is missing');
    const repo = this.config.repositories.find((candidate) => candidate.id === task.repoId);
    assert(repo, 'repository_not_configured', 'repository is no longer configured');
    const inspected = await this.#inspectRemoteEffect({ task, effect, approval, repo });
    if (outcome !== null && outcome !== undefined && outcome !== 'auto') {
      assert(outcome === inspected.outcome, 'reconcile_outcome_mismatch', `GitHub authoritative state reports ${inspected.outcome}, not ${outcome}`);
    }
    const resolvedOutcome = inspected.outcome;
    const receipt = inspected.receipt;
    const previous = effect.receipt?.previousState ?? null;
    const patch = { blockedReason: null, updatedAt: this.now() };
    let state;
    if (resolvedOutcome === 'succeeded') {
      if (effect.type === 'push') {
        assert(receipt && receipt.sha === approval.candidateSha, 'reconcile_receipt_invalid', 'push reconciliation requires the approved candidate SHA');
        state = 'pushed';
      } else if (effect.type === 'create_pr') {
        assert(receipt && Number.isInteger(receipt.number) && receipt.number > 0, 'reconcile_receipt_invalid', 'PR reconciliation requires a positive PR number');
        state = 'pr_open'; patch.prNumber = receipt.number; patch.prUrl = receipt.url ?? null;
      } else if (effect.type === 'merge') {
        assert(receipt && receipt.merged !== false && /^[a-f0-9]{40}$/.test(receipt.sha ?? ''), 'reconcile_receipt_invalid', 'merge reconciliation requires the 40-character merge commit SHA');
        state = 'done'; patch.mergeSha = receipt.sha;
      } else if (effect.type === 'submit_review') {
        assert(receipt && Number.isInteger(receipt.reviewId) && receipt.reviewId > 0 && receipt.commitOid === approval.candidateSha, 'reconcile_receipt_invalid', 'review reconciliation requires the review id bound to the approved candidate SHA');
        state = approval.verdict === 'request_changes' ? 'changes_requested' : 'pr_open';
      } else if (effect.type === 'close_issue') {
        assert(receipt && receipt.closed === true && receipt.issueNumber === task.issueNumber, 'reconcile_receipt_invalid', 'close reconciliation requires confirmation for the approved issue');
        state = 'closed';
      } else if (effect.type === 'rollback') {
        assert(receipt && receipt.branch === approval.branch && Number.isInteger(receipt.number) && receipt.number > 0, 'reconcile_receipt_invalid', 'rollback reconciliation requires the approved branch and revert PR number');
        state = 'rollback_pr_open'; patch.branch = receipt.branch; patch.prNumber = receipt.number; patch.prUrl = receipt.url ?? null;
      } else {
        assert(false, 'reconcile_effect_unsupported', `cannot reconcile unsupported effect type ${effect.type}`);
      }
    } else if (['push', 'create_pr', 'merge'].includes(effect.type)) {
      state = { push: 'candidate_ready', create_pr: 'pushed', merge: 'pr_open' }[effect.type];
    } else {
      const allowed = {
        submit_review: ['pr_open', 'changes_requested'],
        close_issue: ['done', 'merged', 'pr_open'],
        rollback: ['done', 'merged', 'closed', 'rollback_failed'],
      };
      assert(allowed[effect.type]?.includes(previous), 'reconcile_previous_state_required', 'the recorded previous state is required to confirm this effect did not happen');
      state = previous;
    }
    this.ledger.transaction(() => {
      this.ledger.updateEffect(effectKey, resolvedOutcome, { receipt });
      const current = this.ledger.getTask(taskId);
      this.ledger.updateTask(taskId, current.revision, { state, ...patch });
      this._log(taskId, 'effect_reconciled', who, { effectKey, outcome: resolvedOutcome, receipt, previousState: previous });
    });
    return this.getTask(taskId);
  }
}
