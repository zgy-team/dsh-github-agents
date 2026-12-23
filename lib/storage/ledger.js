import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assert } from '../domain/errors.js';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(
  task_id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, issue_number INTEGER NOT NULL, title TEXT NOT NULL,
  state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, base_branch TEXT NOT NULL, base_sha TEXT,
  candidate_sha TEXT, branch TEXT, pr_number INTEGER, pr_url TEXT, merge_sha TEXT,
  runtime_mode TEXT, runtime_fingerprint TEXT, isolation_revision TEXT, policy_revision TEXT NOT NULL,
  config_revision TEXT NOT NULL, max_attempts INTEGER NOT NULL DEFAULT 1, attempts_used INTEGER NOT NULL DEFAULT 0,
  blocked_reason TEXT, worker_range_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  lease_owner TEXT, lease_expires_at TEXT, heartbeat_at TEXT, stop_confirmed INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_task_per_issue ON tasks(repo_id, issue_number)
  WHERE state NOT IN ('done','cancelled','failed','blocked');
CREATE TABLE IF NOT EXISTS attempts(
  attempt_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), role TEXT NOT NULL, sequence INTEGER NOT NULL,
  state TEXT NOT NULL, approval_id TEXT, started_at TEXT NOT NULL, ended_at TEXT, exit_code INTEGER, error_code TEXT, evidence_json TEXT
);
CREATE TABLE IF NOT EXISTS approvals(
  approval_id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(task_id),
  intent_json TEXT NOT NULL, intent_hash TEXT NOT NULL, canonicalization TEXT NOT NULL, created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL, consumed_at TEXT, consumed_count INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS effects(
  effect_key TEXT PRIMARY KEY, effect_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(task_id), type TEXT NOT NULL,
  intent_hash TEXT NOT NULL, status TEXT NOT NULL, receipt_json TEXT, remote_id TEXT, attempt_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS checks(
  check_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), candidate_sha TEXT NOT NULL,
  command_id TEXT NOT NULL, source TEXT NOT NULL, authoritative INTEGER NOT NULL, status TEXT NOT NULL,
  exit_code INTEGER, evidence_json TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reviews(
  review_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), candidate_sha TEXT NOT NULL,
  reviewer TEXT NOT NULL, verdict TEXT NOT NULL, findings TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issue_inbox(
  repo_id TEXT NOT NULL, issue_number INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  url TEXT NOT NULL, remote_state TEXT NOT NULL, author TEXT, labels_json TEXT NOT NULL DEFAULT '[]',
  content_hash TEXT NOT NULL, review_status TEXT NOT NULL DEFAULT 'pending', task_id TEXT REFERENCES tasks(task_id),
  remote_created_at TEXT, remote_updated_at TEXT, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  reviewed_at TEXT, reviewed_by TEXT, PRIMARY KEY(repo_id, issue_number)
);
CREATE INDEX IF NOT EXISTS issue_inbox_review ON issue_inbox(review_status, last_seen_at DESC);
CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, type TEXT NOT NULL, actor TEXT, payload_json TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS configs(
  revision INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, actor TEXT NOT NULL, created_at TEXT NOT NULL
);
`;

const toTask = (row) => row && ({
  taskId: row.task_id, repoId: row.repo_id, issueNumber: row.issue_number, title: row.title, state: row.state,
  revision: row.revision, baseBranch: row.base_branch, baseSha: row.base_sha, candidateSha: row.candidate_sha,
  branch: row.branch, prNumber: row.pr_number, prUrl: row.pr_url, mergeSha: row.merge_sha,
  runtimeMode: row.runtime_mode, runtimeFingerprint: row.runtime_fingerprint, isolationRevision: row.isolation_revision,
  policyRevision: row.policy_revision, configRevision: row.config_revision, maxAttempts: row.max_attempts,
  attemptsUsed: row.attempts_used, blockedReason: row.blocked_reason, workerRange: JSON.parse(row.worker_range_json || '{}'),
  createdAt: row.created_at, updatedAt: row.updated_at, leaseOwner: row.lease_owner, leaseExpiresAt: row.lease_expires_at,
  heartbeatAt: row.heartbeat_at, stopConfirmed: Boolean(row.stop_confirmed),
});
const toApproval = (row) => row && ({
  approvalId: row.approval_id, actor: row.actor, action: row.action, taskId: row.task_id, intentJson: row.intent_json,
  intentHash: row.intent_hash, canonicalization: row.canonicalization, createdAt: row.created_at, expiresAt: row.expires_at,
  consumedAt: row.consumed_at, consumedCount: row.consumed_count, revision: row.revision, ...JSON.parse(row.intent_json),
});
const toEffect = (row) => row && ({ effectKey: row.effect_key, effectId: row.effect_id, taskId: row.task_id, type: row.type, intentHash: row.intent_hash, status: row.status, receipt: row.receipt_json ? JSON.parse(row.receipt_json) : null, remoteId: row.remote_id, attemptCount: row.attempt_count, createdAt: row.created_at, updatedAt: row.updated_at });
const toCheck = (row) => row && ({ checkId: row.check_id, taskId: row.task_id, candidateSha: row.candidate_sha, commandId: row.command_id, source: row.source, authoritative: Boolean(row.authoritative), status: row.status, exitCode: row.exit_code, evidence: row.evidence_json ? JSON.parse(row.evidence_json) : null, createdAt: row.created_at });
const toReview = (row) => row && ({ reviewId: row.review_id, taskId: row.task_id, candidateSha: row.candidate_sha, reviewer: row.reviewer, verdict: row.verdict, findings: row.findings, createdAt: row.created_at });
const toEvent = (row) => row && ({ seq: row.seq, taskId: row.task_id, type: row.type, actor: row.actor, payload: JSON.parse(row.payload_json), at: row.at });
const toIssueInbox = (row) => row && ({
  repoId: row.repo_id, issueNumber: row.issue_number, title: row.title, body: row.body, url: row.url,
  remoteState: row.remote_state, author: row.author, labels: JSON.parse(row.labels_json || '[]'), contentHash: row.content_hash,
  reviewStatus: row.review_status, taskId: row.task_id, remoteCreatedAt: row.remote_created_at, remoteUpdatedAt: row.remote_updated_at,
  firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at, reviewedAt: row.reviewed_at, reviewedBy: row.reviewed_by,
});

export class Ledger {
  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA);
  }
  close() { this.db.close(); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  event(taskId, type, actor, payload = {}, at = new Date().toISOString()) {
    this.db.prepare('INSERT INTO events(task_id,type,actor,payload_json,at) VALUES(?,?,?,?,?)').run(taskId, type, actor, JSON.stringify(payload), at);
  }
  events(taskId = null, limit = 200) {
    const rows = taskId === null
      ? this.db.prepare('SELECT * FROM events ORDER BY seq DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT ?').all(taskId, limit);
    return rows.reverse().map(toEvent);
  }
  insertTask(task) {
    this.db.prepare(`INSERT INTO tasks(task_id,repo_id,issue_number,title,state,revision,base_branch,base_sha,candidate_sha,branch,runtime_mode,runtime_fingerprint,isolation_revision,policy_revision,config_revision,max_attempts,blocked_reason,worker_range_json,created_at,updated_at)
      VALUES(?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      task.taskId, task.repoId, task.issueNumber, task.title, task.state, task.baseBranch, task.baseSha ?? null,
      task.candidateSha ?? null, task.branch ?? null, task.runtimeMode ?? null, task.runtimeFingerprint ?? null,
      task.isolationRevision ?? null, task.policyRevision, task.configRevision, task.maxAttempts ?? 1, task.blockedReason ?? null,
      JSON.stringify(task.workerRange ?? {}), task.createdAt, task.updatedAt);
  }
  getTask(taskId) { return toTask(this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId)); }
  listTasks() { return this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all().map(toTask); }
  findActiveTaskByIssue(repoId, issueNumber) {
    return toTask(this.db.prepare("SELECT * FROM tasks WHERE repo_id=? AND issue_number=? AND state NOT IN ('done','cancelled','failed','blocked') ORDER BY created_at DESC LIMIT 1").get(repoId, issueNumber));
  }
  getIssueInbox(repoId, issueNumber) { return toIssueInbox(this.db.prepare('SELECT * FROM issue_inbox WHERE repo_id=? AND issue_number=?').get(repoId, issueNumber)); }
  listIssueInbox() { return this.db.prepare("SELECT * FROM issue_inbox ORDER BY CASE review_status WHEN 'pending' THEN 0 ELSE 1 END, last_seen_at DESC LIMIT 200").all().map(toIssueInbox); }
  countPendingIssues() { return this.db.prepare("SELECT COUNT(*) AS n FROM issue_inbox WHERE review_status='pending'").get().n; }
  upsertIssueInbox(issue, at) {
    const existing = this.getIssueInbox(issue.repoId, issue.issueNumber);
    const values = [issue.title, issue.body, issue.url, issue.remoteState, issue.author, JSON.stringify(issue.labels), issue.contentHash, issue.remoteCreatedAt, issue.remoteUpdatedAt, at];
    if (!existing) {
      this.db.prepare(`INSERT INTO issue_inbox(repo_id,issue_number,title,body,url,remote_state,author,labels_json,content_hash,remote_created_at,remote_updated_at,first_seen_at,last_seen_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(issue.repoId, issue.issueNumber, ...values.slice(0, 9), at, at);
      return { entry: this.getIssueInbox(issue.repoId, issue.issueNumber), outcome: 'discovered' };
    }
    const outcome = existing.contentHash === issue.contentHash ? 'unchanged' : 'updated';
    this.db.prepare(`UPDATE issue_inbox SET title=?,body=?,url=?,remote_state=?,author=?,labels_json=?,content_hash=?,remote_created_at=?,remote_updated_at=?,last_seen_at=?
      WHERE repo_id=? AND issue_number=?`).run(...values, issue.repoId, issue.issueNumber);
    return { entry: this.getIssueInbox(issue.repoId, issue.issueNumber), outcome };
  }
  reviewIssueInbox(repoId, issueNumber, status, actor, at, taskId = null) {
    const result = this.db.prepare(`UPDATE issue_inbox SET review_status=?,reviewed_by=?,reviewed_at=?,task_id=COALESCE(?,task_id)
      WHERE repo_id=? AND issue_number=?`).run(status, actor, at, taskId, repoId, issueNumber);
    assert(result.changes === 1, 'issue_not_found', 'issue is not present in the intake queue');
    return this.getIssueInbox(repoId, issueNumber);
  }
  /** Optimistic concurrency: caller must hold expectedRevision from the row it read. */
  updateTask(taskId, expectedRevision, patch) {
    const allowed = { state: 'state', title: 'title', baseSha: 'base_sha', candidateSha: 'candidate_sha', branch: 'branch', prNumber: 'pr_number', prUrl: 'pr_url', mergeSha: 'merge_sha', runtimeMode: 'runtime_mode', runtimeFingerprint: 'runtime_fingerprint', isolationRevision: 'isolation_revision', policyRevision: 'policy_revision', configRevision: 'config_revision', maxAttempts: 'max_attempts', attemptsUsed: 'attempts_used', blockedReason: 'blocked_reason', workerRange: 'worker_range_json', leaseOwner: 'lease_owner', leaseExpiresAt: 'lease_expires_at', heartbeatAt: 'heartbeat_at', stopConfirmed: 'stop_confirmed', updatedAt: 'updated_at' };
    const sets = []; const values = [];
    for (const [key, value] of Object.entries(patch)) {
      assert(key in allowed, 'invalid_patch', `cannot update task field ${key}`);
      sets.push(`${allowed[key]} = ?`); values.push(key === 'workerRange' ? JSON.stringify(value) : key === 'stopConfirmed' ? Number(Boolean(value)) : value);
    }
    if (sets.length === 0) return this.getTask(taskId);
    const result = this.db.prepare(`UPDATE tasks SET ${sets.join(', ')}, revision = revision + 1 WHERE task_id = ? AND revision = ?`).run(...values, taskId, expectedRevision);
    assert(result.changes === 1, 'revision_conflict', 'task was changed by another operation; reload before retrying');
    return this.getTask(taskId);
  }
  claimNextQueued(owner, now, leaseMs, maxConcurrent, maxPerRepository, canAdmit) {
    return this.transaction(() => {
      const running = this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state = 'running'").get().n;
      if (running >= maxConcurrent) return null;
      const rows = this.db.prepare("SELECT * FROM tasks WHERE state = 'queued' ORDER BY created_at ASC").all().map(toTask);
      for (const task of rows) {
        const sameRepo = this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state = 'running' AND repo_id = ?").get(task.repoId).n;
        if (sameRepo >= maxPerRepository) continue;
        const blocked = canAdmit(task);
        if (blocked) {
          this.db.prepare("UPDATE tasks SET state='blocked', blocked_reason=?, revision=revision+1, updated_at=? WHERE task_id=? AND revision=?").run(blocked, now, task.taskId, task.revision);
          this.event(task.taskId, 'admission_blocked', 'scheduler', { reason: blocked }, now);
          continue;
        }
        const until = new Date(Date.parse(now) + leaseMs).toISOString();
        const changed = this.db.prepare("UPDATE tasks SET state='running', lease_owner=?, lease_expires_at=?, heartbeat_at=?, blocked_reason=NULL, revision=revision+1, updated_at=? WHERE task_id=? AND revision=? AND state='queued'").run(owner, until, now, now, task.taskId, task.revision);
        if (changed.changes !== 1) continue;
        this.db.prepare('UPDATE tasks SET attempts_used = attempts_used + 1 WHERE task_id = ?').run(task.taskId);
        this.event(task.taskId, 'claimed', owner, { leaseExpiresAt: until }, now);
        return this.getTask(task.taskId);
      }
      return null;
    });
  }
  heartbeat(taskId, owner, now, leaseMs) {
    const until = new Date(Date.parse(now) + leaseMs).toISOString();
    const changed = this.db.prepare("UPDATE tasks SET heartbeat_at=?, lease_expires_at=? WHERE task_id=? AND lease_owner=? AND state='running'").run(now, until, taskId, owner);
    assert(changed.changes === 1, 'lease_lost', 'scheduler no longer owns this task lease');
  }
  /** Lease expiry never implies the worker stopped. It becomes reconciling until stop evidence is confirmed. */
  reconcileExpiredLeases(now) {
    const rows = this.db.prepare("SELECT * FROM tasks WHERE state='running' AND lease_expires_at < ?").all(now).map(toTask);
    for (const task of rows) {
      const changed = this.db.prepare("UPDATE tasks SET state='reconciling', blocked_reason='lease_expired_stop_unconfirmed', stop_confirmed=0, lease_owner=NULL, revision=revision+1, updated_at=? WHERE task_id=? AND revision=?").run(now, task.taskId, task.revision);
      if (changed.changes === 1) this.event(task.taskId, 'lease_expired', 'scheduler', { previousOwner: task.leaseOwner }, now);
    }
    return rows.length;
  }
  insertAttempt(attempt) { this.db.prepare('INSERT INTO attempts(attempt_id,task_id,role,sequence,state,approval_id,started_at) VALUES(?,?,?,?,?,?,?)').run(attempt.attemptId, attempt.taskId, attempt.role, attempt.sequence, attempt.state, attempt.approvalId ?? null, attempt.startedAt); }
  finishAttempt(attemptId, state, { exitCode = null, errorCode = null, evidence = null, endedAt = new Date().toISOString() } = {}) {
    this.db.prepare('UPDATE attempts SET state=?, exit_code=?, error_code=?, evidence_json=?, ended_at=? WHERE attempt_id=?').run(state, exitCode, errorCode, evidence ? JSON.stringify(evidence) : null, endedAt, attemptId);
  }
  listAttempts(taskId) { return this.db.prepare('SELECT * FROM attempts WHERE task_id=? ORDER BY sequence').all(taskId).map((r) => ({ attemptId: r.attempt_id, taskId: r.task_id, role: r.role, sequence: r.sequence, state: r.state, approvalId: r.approval_id, startedAt: r.started_at, endedAt: r.ended_at, exitCode: r.exit_code, errorCode: r.error_code, evidence: r.evidence_json ? JSON.parse(r.evidence_json) : null })); }
  insertApproval(a) {
    this.db.prepare('INSERT INTO approvals(approval_id,actor,action,task_id,intent_json,intent_hash,canonicalization,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)').run(a.approvalId, a.actor, a.action, a.taskId, a.intentJson, a.intentHash, 'RFC8785-v1', a.createdAt, a.expiresAt);
    return this.getApproval(a.approvalId);
  }
  getApproval(id) { return toApproval(this.db.prepare('SELECT * FROM approvals WHERE approval_id=?').get(id)); }
  listApprovals(taskId = null) { return (taskId ? this.db.prepare('SELECT * FROM approvals WHERE task_id=? ORDER BY created_at DESC').all(taskId) : this.db.prepare('SELECT * FROM approvals ORDER BY created_at DESC').all()).map(toApproval); }
  consumeApproval(id, expectedRevision, maxUses = 1) {
    const current = this.getApproval(id);
    assert(current && current.revision === expectedRevision, 'revision_conflict', 'approval revision is stale');
    assert(!current.consumedAt, 'approval_already_consumed', 'approval was already consumed');
    assert(current.consumedCount < maxUses, 'approval_exhausted', 'approval attempt allowance is exhausted');
    const nextCount = current.consumedCount + 1;
    const consumedAt = nextCount >= maxUses ? new Date().toISOString() : null;
    const result = this.db.prepare('UPDATE approvals SET consumed_at=?, consumed_count=?, revision=revision+1 WHERE approval_id=? AND revision=? AND consumed_at IS NULL').run(consumedAt, nextCount, id, expectedRevision);
    assert(result.changes === 1, 'approval_already_consumed', 'approval was already consumed');
  }
  revokeApproval(id, expectedRevision) {
    const result = this.db.prepare('UPDATE approvals SET consumed_at=?, revision=revision+1 WHERE approval_id=? AND revision=? AND consumed_at IS NULL').run(new Date().toISOString(), id, expectedRevision);
    assert(result.changes === 1, 'approval_already_consumed', 'approval is no longer pending');
  }
  getEffect(key) { return toEffect(this.db.prepare('SELECT * FROM effects WHERE effect_key=?').get(key)); }
  createEffect(key, taskId, type, hash, now) {
    this.db.prepare("INSERT INTO effects(effect_key,effect_id,task_id,type,intent_hash,status,attempt_count,created_at,updated_at) VALUES(?,?,?,?,?,'intent',0,?,?)").run(key, randomUUID(), taskId, type, hash, now, now);
    return this.getEffect(key);
  }
  updateEffect(key, status, { receipt, remoteId } = {}) {
    this.db.prepare('UPDATE effects SET status=?, receipt_json=COALESCE(?,receipt_json), remote_id=COALESCE(?,remote_id), attempt_count=CASE WHEN ? THEN attempt_count+1 ELSE attempt_count END, updated_at=? WHERE effect_key=?').run(status, receipt ? JSON.stringify(receipt) : null, remoteId ?? null, status === 'calling' ? 1 : 0, new Date().toISOString(), key);
    return this.getEffect(key);
  }
  listEffects(taskId = null) { return (taskId ? this.db.prepare('SELECT * FROM effects WHERE task_id=? ORDER BY created_at DESC').all(taskId) : this.db.prepare('SELECT * FROM effects ORDER BY created_at DESC').all()).map(toEffect); }
  insertCheck(c) { const id = randomUUID(); this.db.prepare('INSERT INTO checks(check_id,task_id,candidate_sha,command_id,source,authoritative,status,exit_code,evidence_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, c.taskId, c.candidateSha, c.commandId, c.source, Number(Boolean(c.authoritative)), c.status, c.exitCode ?? null, c.evidence ? JSON.stringify(c.evidence) : null, new Date().toISOString()); return this.listChecks(c.taskId)[0]; }
  listChecks(taskId) { return this.db.prepare('SELECT * FROM checks WHERE task_id=? ORDER BY created_at DESC, rowid DESC').all(taskId).map(toCheck); }
  insertReview(r) { const id = randomUUID(); this.db.prepare('INSERT INTO reviews(review_id,task_id,candidate_sha,reviewer,verdict,findings,created_at) VALUES(?,?,?,?,?,?,?)').run(id, r.taskId, r.candidateSha, r.reviewer, r.verdict, r.findings, new Date().toISOString()); return { reviewId: id, ...r }; }
  listReviews(taskId) { return this.db.prepare('SELECT * FROM reviews WHERE task_id=? ORDER BY created_at DESC').all(taskId).map(toReview); }
  saveConfig(json, hash, actor) { const existing = this.db.prepare('SELECT * FROM configs WHERE hash=?').get(hash); if (existing) return { revision: existing.revision, hash, json: existing.json, actor: existing.actor, createdAt: existing.created_at }; this.db.prepare('INSERT INTO configs(json,hash,actor,created_at) VALUES(?,?,?,?)').run(json, hash, actor, new Date().toISOString()); const row = this.db.prepare('SELECT * FROM configs WHERE hash=?').get(hash); return { revision: row.revision, hash, json: row.json, actor: row.actor, createdAt: row.created_at }; }
  latestConfig() { const row = this.db.prepare('SELECT * FROM configs ORDER BY revision DESC LIMIT 1').get(); return row && { revision: row.revision, hash: row.hash, json: row.json, actor: row.actor, createdAt: row.created_at }; }
}
