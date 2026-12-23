import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assert } from '../domain/errors.js';
import { jcsCanonicalize } from '../security/jcs.js';

const REPO_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF = /^[A-Za-z0-9._/-]{1,200}$/;
const COMMAND_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Default schema v1. This is the single source used by validation, hashing, CLI and UI. */
export const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: 1,
  enabled: false,
  repositories: [],
  scheduler: { maxConcurrent: 1, maxPerRepository: 1, autoClaim: false, leaseMs: 120000, heartbeatMs: 15000 },
  issueIntake: { enabled: false, mode: 'review', intervalMs: 60000, limit: 100 },
  runtime: { mode: 'purge-compatible', requireTrusted: true, acceptedFingerprints: [] },
  isolation: { backend: null, network: 'deny', privateHome: true, processTreeKill: true },
  runner: { kind: 'headless', profile: 'dga-dev', commandMode: 'brokered', timeoutMs: 900000, maxAttempts: 2 },
  workspace: { mode: 'source-export' },
  roles: { developer: { profile: null }, reviewer: { profile: 'dga-review' }, coordinator: { profile: null }, architect: { profile: null } },
  review: { workspace: 'disposable-copy' },
  budget: { maxRunMs: 1800000, maxCost: null },
  publish: { requireApproval: true, freshGateRequired: true, autoMerge: false, autoClose: false },
  retention: { days: 14 },
  github: { credentialSource: 'gh-controller' },
});

function clone(value) { return structuredClone(value); }

function exactly(object, allowed, path) {
  assert(object && typeof object === 'object' && !Array.isArray(object), 'invalid_config', `${path} must be an object`);
  for (const key of Object.keys(object)) assert(allowed.includes(key), 'invalid_config', `unknown configuration field: ${path}.${key}`);
}

function merge(defaults, supplied, path = '') {
  if (supplied === undefined) return clone(defaults);
  if (defaults === null || typeof defaults !== 'object' || Array.isArray(defaults)) return clone(supplied);
  exactly(supplied, Object.keys(defaults), path || 'config');
  const result = {};
  for (const key of Object.keys(defaults)) result[key] = merge(defaults[key], supplied[key], path ? `${path}.${key}` : key);
  return result;
}

function integer(value, path, min, max = Number.MAX_SAFE_INTEGER) {
  assert(Number.isInteger(value) && value >= min && value <= max, 'invalid_config', `${path} must be an integer between ${min} and ${max}`);
}

function validateRepositories(list) {
  assert(Array.isArray(list), 'invalid_config', 'repositories must be an array');
  const ids = new Set();
  for (const [index, repo] of list.entries()) {
    const path = `repositories[${index}]`;
    exactly(repo, ['id', 'fullName', 'baseBranch', 'allowedCommands', 'commands', 'filePolicy', 'workspaceDir'], path);
    assert(REPO_ID.test(repo.id ?? ''), 'invalid_config', `${path}.id is required (lowercase stable id)`);
    assert(!ids.has(repo.id), 'invalid_config', `${path}.id is duplicated`);
    ids.add(repo.id);
    assert(REPOSITORY.test(repo.fullName ?? ''), 'invalid_config', `${path}.fullName must be owner/name`);
    assert(REF.test(repo.baseBranch ?? '') && !repo.baseBranch.startsWith('-') && !repo.baseBranch.includes('..'), 'invalid_config', `${path}.baseBranch is invalid`);
    assert(Array.isArray(repo.allowedCommands) && repo.allowedCommands.every((id) => typeof id === 'string' && COMMAND_ID.test(id)), 'invalid_config', `${path}.allowedCommands must be command ids`);
    assert(new Set(repo.allowedCommands).size === repo.allowedCommands.length, 'invalid_config', `${path}.allowedCommands must not contain duplicates`);
    if (repo.commands !== undefined) {
      exactly(repo.commands, repo.allowedCommands, `${path}.commands`);
      for (const commandId of Object.keys(repo.commands)) {
        const definition = repo.commands[commandId];
        const commandPath = `${path}.commands.${commandId}`;
        exactly(definition, ['executable', 'argv', 'timeoutMs'], commandPath);
        assert(typeof definition.executable === 'string'
          && definition.executable.length > 0 && definition.executable.length <= 520
          && !definition.executable.includes('\0')
          && /^(?:[A-Za-z]:[\\/]|\/).+\.exe$/i.test(definition.executable), 'invalid_config', `${commandPath}.executable must be an absolute .exe path (commands run without a shell)`);
        assert(Array.isArray(definition.argv) && definition.argv.length <= 128
          && definition.argv.every((item) => typeof item === 'string' && item.length <= 4096 && !item.includes('\0')), 'invalid_config', `${commandPath}.argv must be an array of plain strings (no NUL, max 128 items)`);
        const timeoutMs = definition.timeoutMs ?? 120000;
        integer(timeoutMs, `${commandPath}.timeoutMs`, 100, 3600000);
        if (definition.timeoutMs === undefined) definition.timeoutMs = timeoutMs;
      }
    }
    exactly(repo.filePolicy, ['deny', 'maxChangedFiles', 'maxBytes'], `${path}.filePolicy`);
    assert(Array.isArray(repo.filePolicy.deny) && repo.filePolicy.deny.every((item) => typeof item === 'string'), 'invalid_config', `${path}.filePolicy.deny must be strings`);
    assert(typeof repo.workspaceDir === 'string' && /^[A-Za-z]:[\\/]|^\//.test(repo.workspaceDir), 'invalid_config', `${path}.workspaceDir must be an absolute controller-owned checkout path`);
    integer(repo.filePolicy.maxChangedFiles, `${path}.filePolicy.maxChangedFiles`, 1, 100000);
    integer(repo.filePolicy.maxBytes, `${path}.filePolicy.maxBytes`, 1, 10737418240);
  }
}

/** Validate hard safety invariants and strict schema. Returns a frozen-by-convention copy. */
export function validateConfig(input) {
  const config = merge(DEFAULT_CONFIG, input ?? {});
  exactly(config, Object.keys(DEFAULT_CONFIG), 'config');
  assert(config.schemaVersion === 1, 'invalid_config', 'schemaVersion must be 1');
  assert(typeof config.enabled === 'boolean', 'invalid_config', 'enabled must be boolean');
  validateRepositories(config.repositories);
  const s = config.scheduler;
  exactly(s, Object.keys(DEFAULT_CONFIG.scheduler), 'scheduler');
  integer(s.maxConcurrent, 'scheduler.maxConcurrent', 1, 16);
  assert(s.maxPerRepository === 1, 'invalid_config', 'scheduler.maxPerRepository must be 1 in schema v1');
  assert(typeof s.autoClaim === 'boolean', 'invalid_config', 'scheduler.autoClaim must be boolean');
  integer(s.leaseMs, 'scheduler.leaseMs', 1000, 86400000);
  integer(s.heartbeatMs, 'scheduler.heartbeatMs', 100, 43200000);
  assert(s.heartbeatMs * 2 < s.leaseMs, 'invalid_config', 'scheduler.heartbeatMs must be less than leaseMs / 2');
  const intake = config.issueIntake;
  exactly(intake, Object.keys(DEFAULT_CONFIG.issueIntake), 'issueIntake');
  assert(typeof intake.enabled === 'boolean', 'invalid_config', 'issueIntake.enabled must be boolean');
  assert(intake.mode === 'review', 'invalid_config', 'issueIntake.mode must remain review; automatic replies are not enabled by intake');
  integer(intake.intervalMs, 'issueIntake.intervalMs', 1000, 3600000);
  integer(intake.limit, 'issueIntake.limit', 1, 100);
  const r = config.runtime;
  exactly(r, Object.keys(DEFAULT_CONFIG.runtime), 'runtime');
  assert(['upstream', 'purge-compatible'].includes(r.mode), 'invalid_config', 'runtime.mode must be upstream or purge-compatible');
  assert(r.requireTrusted === true, 'invalid_config', 'runtime.requireTrusted must remain true');
  assert(Array.isArray(r.acceptedFingerprints) && r.acceptedFingerprints.every((item) => /^[a-f0-9]{64}$/.test(item)), 'invalid_config', 'runtime.acceptedFingerprints must contain lowercase SHA-256 fingerprints');
  const i = config.isolation;
  exactly(i, Object.keys(DEFAULT_CONFIG.isolation), 'isolation');
  assert(i.backend === null || typeof i.backend === 'string', 'invalid_config', 'isolation.backend must be null or adapter name');
  assert(i.network === 'deny', 'invalid_config', 'isolation.network must remain deny without a separate approved revision');
  assert(i.privateHome === true, 'invalid_config', 'isolation.privateHome must remain true');
  assert(i.processTreeKill === true, 'invalid_config', 'isolation.processTreeKill must remain true');
  if (r.mode === 'purge-compatible' && config.enabled) assert(i.backend !== null, 'invalid_config', 'purge-compatible execution requires an external isolation backend');
  const runner = config.runner;
  exactly(runner, Object.keys(DEFAULT_CONFIG.runner), 'runner');
  assert(['headless', 'mock'].includes(runner.kind), 'invalid_config', 'runner.kind must be headless or mock');
  assert(typeof runner.profile === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runner.profile), 'invalid_config', 'runner.profile is invalid');
  assert(runner.commandMode === 'brokered', 'invalid_config', 'runner.commandMode must remain brokered');
  integer(runner.timeoutMs, 'runner.timeoutMs', 1000, 86400000);
  integer(runner.maxAttempts, 'runner.maxAttempts', 1, 10);
  assert(config.workspace.mode === 'source-export', 'invalid_config', 'workspace.mode must remain source-export');
  for (const role of ['developer', 'reviewer', 'coordinator', 'architect']) {
    exactly(config.roles[role], ['profile'], `roles.${role}`);
    const profile = config.roles[role].profile;
    assert(profile === null || (typeof profile === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(profile)), 'invalid_config', `roles.${role}.profile is invalid`);
  }
  assert(config.review.workspace === 'disposable-copy', 'invalid_config', 'review.workspace must remain disposable-copy');
  integer(config.budget.maxRunMs, 'budget.maxRunMs', 1000, 604800000);
  assert(config.budget.maxCost === null || (typeof config.budget.maxCost === 'number' && config.budget.maxCost > 0), 'invalid_config', 'budget.maxCost must be null (unknown) or a positive amount'); 
  exactly(config.publish, Object.keys(DEFAULT_CONFIG.publish), 'publish');
  assert(config.publish.requireApproval === true && config.publish.freshGateRequired === true, 'invalid_config', 'publish approval and fresh gate are mandatory');
  assert(config.publish.autoMerge === false, 'invalid_config', 'automatic merge is not permitted');
  assert(typeof config.publish.autoClose === 'boolean', 'invalid_config', 'publish.autoClose must be boolean');
  integer(config.retention.days, 'retention.days', 1, 3650);
  assert(config.github.credentialSource === 'gh-controller', 'invalid_config', 'github.credentialSource must remain gh-controller');
  return config;
}

export function configJson(config) { return jcsCanonicalize(validateConfig(config)); }
export function configRevision(config) { return createHash('sha256').update(configJson(config), 'utf8').digest('hex'); }

export function loadConfigFile(path) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch (error) { assert(false, 'invalid_config', `cannot read configuration: ${error.message}`); }
  return validateConfig(parsed);
}

/** Effective execution blockers. Every entry is reported truthfully by the UI. */
export function executionBlockers(config) {
  const blockers = [];
  if (!config.enabled) blockers.push('config_disabled');
  if (config.runtime.acceptedFingerprints.length === 0) blockers.push('no_accepted_runtime_fingerprint');
  if (config.isolation.backend === null) blockers.push('external_isolation_not_configured');
  if (config.repositories.some((repo) => repo.allowedCommands.some((id) => !repo.commands?.[id]))) blockers.push('commands_not_configured');
  return blockers;
}
