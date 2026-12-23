import { createHash, randomUUID } from 'node:crypto';
import { assert } from './errors.js';
import { jcsCanonicalize } from '../security/jcs.js';

export const ACTIONS = Object.freeze(['run', 'push', 'create_pr', 'submit_review', 'merge', 'rollback', 'close_issue']);
const MODEL_ACTOR = /^(model|assistant|agent|bot|worker|issue|comment)(?:[:_/-]|$)/i;
const SHA = /^[a-f0-9]{40}$/;
const REF_NAME = /^[A-Za-z0-9._/-]{1,200}$/;

export function assertHumanActor(actor) {
  assert(typeof actor === 'string' && actor.trim().length >= 2 && actor.trim().length <= 128, 'invalid_actor', 'an explicit human maintainer identity is required');
  assert(!MODEL_ACTOR.test(actor.trim()), 'model_cannot_authorize', 'models, workers, issues and comments cannot grant authorization');
  return actor.trim();
}

/** Build canonical immutable effect intent. Only controller code calls this after reading human input. */
export function buildIntent(action, input, now) {
  assert(ACTIONS.includes(action), 'invalid_action', `unsupported action: ${action}`);
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(new Date(now).getTime() + (input.ttlMs ?? 3600000)).toISOString();
  const intent = {
    version: 1, action, taskId: input.taskId, repoId: input.repoId, fullName: input.fullName,
    baseBranch: input.baseBranch, baseSha: input.baseSha ?? null, candidateSha: input.candidateSha ?? null, mergeSha: input.mergeSha ?? null,
    policyRevision: input.policyRevision, configRevision: input.configRevision,
    runtimeMode: input.runtimeMode ?? null, runtimeFingerprint: input.runtimeFingerprint ?? null,
    isolationRevision: input.isolationRevision ?? null, branch: input.branch ?? null,
    title: action === 'create_pr' || action === 'merge' ? String(input.title ?? '').slice(0, 200) : null,
    body: action === 'create_pr' || action === 'submit_review' ? String(input.body ?? '').slice(0, 60000) : null,
    verdict: action === 'submit_review' ? input.verdict : null,
    issueNumber: action === 'close_issue' ? input.issueNumber : null,
    mergeMethod: action === 'merge' ? (input.mergeMethod ?? 'merge') : null,
    maxAttempts: action === 'run' ? Math.max(1, Number(input.maxAttempts) || 1) : null,
    createdAt, expiresAt, nonce: randomUUID(),
  };
  if (action !== 'run') assert(SHA.test(intent.candidateSha ?? ''), 'candidate_sha_required', `${action} requires an exact candidate SHA`);
  if (action === 'rollback') {
    assert(SHA.test(intent.mergeSha ?? ''), 'merge_sha_required', 'rollback requires the exact merge commit SHA');
    assert(intent.branch !== null && REF_NAME.test(intent.branch) && !intent.branch.startsWith('-') && !intent.branch.includes('..'), 'invalid_branch', 'rollback branch name is unsafe');
  }
  if (intent.branch !== null) assert(REF_NAME.test(intent.branch) && !intent.branch.startsWith('-') && !intent.branch.includes('..'), 'invalid_branch', 'branch name is unsafe');
  if (action === 'merge') assert(['merge', 'squash', 'rebase'].includes(intent.mergeMethod), 'invalid_merge_method', 'mergeMethod must be merge, squash or rebase');
  if (action === 'submit_review') assert(['approve', 'request_changes'].includes(intent.verdict), 'invalid_review_verdict', 'review verdict must be approve or request_changes');
  if (action === 'close_issue') assert(Number.isInteger(intent.issueNumber) && intent.issueNumber > 0, 'invalid_issue', 'close_issue requires the exact issue number');
  const json = jcsCanonicalize(intent);
  return { intent, intentJson: json, intentHash: sha256(json) };
}

export function sha256(text) { return createHash('sha256').update(text, 'utf8').digest('hex'); }

/** Compare approval intent to the current task/config/runtime snapshot before use. */
export function approvalMatches(approval, expected) {
  if (!approval) return 'approval_missing';
  if (approval.consumedAt) return 'approval_consumed';
  if (Date.parse(approval.expiresAt) <= Date.now()) return 'approval_expired';
  if (sha256(approval.intentJson) !== approval.intentHash) return 'approval_intent_hash_mismatch';
  for (const key of ['taskId', 'repoId', 'fullName', 'baseBranch', 'baseSha', 'candidateSha', 'mergeSha', 'policyRevision', 'configRevision', 'runtimeMode', 'runtimeFingerprint', 'isolationRevision', 'branch', 'verdict', 'issueNumber']) {
    if (expected[key] !== undefined && expected[key] !== approval[key]) return `approval_scope_mismatch:${key}`;
  }
  return null;
}

export function uniqueEffectKey(approval) { return `${approval.action}:${approval.taskId}:${approval.intentHash}`; }

export function isAllowedBranch(branch, taskId, baseBranch) {
  return typeof branch === 'string' && branch.startsWith(`dga/${taskId}/`) && branch !== baseBranch;
}

export function isSafeRemoteUrl(url) {
  return url.startsWith('https://github.com/') || url.startsWith('git@github.com:');
}
