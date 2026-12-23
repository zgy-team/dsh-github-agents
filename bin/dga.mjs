#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RuntimeService } from '../lib/app/index.js';
import { TaskService } from '../lib/app/task-service.js';
import { GhGitHubAdapter } from '../lib/github/gh-adapter.js';
import { WindowsFreshGateRunner } from '../lib/worker/fresh-gate-runner.js';
import { WindowsHeadlessWorkerRunner } from '../lib/worker/windows-worker-runner.js';
import { loadConfigFile, validateConfig } from '../lib/config/registry.js';

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--')) throw new Error(`unexpected argument: ${argument}`);
    const name = argument.slice(2);
    if (name === 'pretty') { options.pretty = true; continue; }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`missing value for --${name}`);
    options[name] = value; index += 1;
  }
  return options;
}

function usage() {
  return [
    'Usage:',
    '  dga runtime attest --manifest <runtime.local.json> [--config <config.json>] [--evidence <probes.json>] [--output <attestation.json>] [--pretty]',
    '  dga task list|dashboard|issue-inbox --db <controller.sqlite> [--config <config.json>] [--pretty]',
    '  dga task sync-issues --db <db> --config <config.json> --actor <maintainer> [--pretty]',
    '  dga task accept-issue|dismiss-issue --db <db> --config <config.json> --repo <id> --issue <n> --actor <maintainer> [--pretty]',
    '  dga task create --db <db> --config <config.json> --repo <id> --issue <n> --title <text> --actor <maintainer> [--body <text>]',
    '  dga task request-approval --db <db> --config <config.json> --task <id> --action run|push|create_pr|submit_review|merge|rollback|close_issue --actor <maintainer> [--merge-method squash] [--verdict approve|request_changes] [--title <text>] [--body <text>]',
    '  dga task execute --db <db> --config <config.json> --task <id> --approval <id> --actor <maintainer>',
    '  dga task fresh-gate --db <db> --config <config.json> --task <id> --actor <maintainer>',
    '  dga task check --db <db> --config <config.json> --task <id> --command <commandId> --status passed|failed [--source reported] [--exit-code <n>]',
    '  dga task review --db <db> --config <config.json> --task <id> --reviewer <name> --verdict approved|changes_requested [--findings <text>]',
    '  dga task reject|retry|cancel|confirm-stopped|reconcile-effect|tick ... (see controller docs)',
    '',
    'Task execution accepts --manifest <runtime.local.json> [--evidence <probes.json>] to build M0 admission in this process. Worker execution and the isolated fresh gate require Windows, a trusted admission with exact accepted fingerprint and probe evidence, and enabled controller configuration. GitHub writes happen only through explicit maintainer approvals.',
  ].join('\n');
}

async function controller(options, { github = true, freshGate = false } = {}) {
  const db = options.db ?? path.join(process.env.DGA_DATA_DIR || path.join(os.homedir(), '.dsh', 'github-agents'), 'controller.sqlite');
  const config = options.config ? loadConfigFile(options.config) : validateConfig({});
  const runtimeService = new RuntimeService();
  let admission = { decision: 'not-attested', fingerprint: null, isolationRevision: 'unassigned', reasons: ['runtime_not_attested'] };
  const runtimeAdmission = options.manifest ? {
    admission: () => admission,
    async attest() {
      const result = await runtimeService.attest({ manifestPath: options.manifest, configPath: options.config ?? null, evidencePath: options.evidence ?? null });
      admission = {
        decision: result.attestation.decision, fingerprint: result.attestation.fingerprint,
        isolationRevision: result.attestation.isolationRevision, reasons: result.attestation.reasons,
      };
      return result;
    },
  } : null;
  if (runtimeAdmission) {
    try { await runtimeAdmission.attest(); }
    catch (error) { admission = { ...admission, reasons: [String(error.code ?? 'runtime_attestation_error')] }; }
  }
  let service;
  const workerRunner = runtimeAdmission && process.platform === 'win32'
    ? new WindowsHeadlessWorkerRunner({
      runtimeAdmission, runtimeService, configProvider: () => service.currentConfigSnapshot().config,
      manifestPath: options.manifest, evidencePath: options.evidence ?? null, rpcConfigPath: options.config ?? null,
    })
    : null;
  service = new TaskService({
    dbPath: db, config, github: github ? new GhGitHubAdapter() : null,
    runtimeAdmission, workerRunner, autoStartScheduler: github,
    freshGateRunner: freshGate && process.platform === 'win32' ? new WindowsFreshGateRunner({ configProvider: () => config, manifestPath: options.manifest ?? null }) : null,
  });
  return service;
}

async function taskCommand(action, options) {
  switch (action) {
    case 'list': {
      const service = await controller(options, { github: false });
      try { return { tasks: service.listTasks() }; } finally { service.close(); }
    }
    case 'dashboard': {
      const service = await controller(options, { freshGate: true }); try { return service.dashboard(); } finally { service.close(); }
    }
    case 'issue-inbox': {
      const service = await controller(options, { github: false });
      try { return { issueIntake: service.issueIntakeSnapshot(), issues: service.dashboard().issueInbox }; } finally { service.close(); }
    }
    case 'sync-issues': {
      const service = await controller(options);
      try { return await service.syncIssueIntake({ actor: options.actor }); } finally { service.close(); }
    }
    case 'accept-issue': {
      const service = await controller(options, { github: false });
      try { return service.acceptIssue({ repoId: options.repo, issueNumber: Number(options.issue), actor: options.actor }); } finally { service.close(); }
    }
    case 'dismiss-issue': {
      const service = await controller(options, { github: false });
      try { return service.dismissIssue({ repoId: options.repo, issueNumber: Number(options.issue), actor: options.actor }); } finally { service.close(); }
    }
    case 'create': {
      const service = await controller(options);
      try { return service.createTask({ repoId: options.repo, issueNumber: Number(options.issue), title: options.title, body: options.body ?? '', actor: options.actor }); } finally { service.close(); }
    }
    case 'request-approval': {
      const service = await controller(options);
      try { return service.requestApproval({ taskId: options.task, action: options.action, actor: options.actor, title: options.title, body: options.body ?? '', mergeMethod: options['merge-method'] ?? 'merge', verdict: options.verdict ?? null, ttlMs: options['ttl-ms'] ? Number(options['ttl-ms']) : undefined }); } finally { service.close(); }
    }
    case 'execute': {
      const service = await controller(options);
      try { return await service.executeApproval({ taskId: options.task, approvalId: options.approval, actor: options.actor }); } finally { service.close(); }
    }
    case 'check': {
      const service = await controller(options, { github: false });
      try {
        const source = options.source ?? 'reported';
        return service.recordCheck({ taskId: options.task, candidateSha: options['candidate-sha'], commandId: options.command, source, authoritative: false, status: options.status, exitCode: options['exit-code'] === undefined ? null : Number(options['exit-code']), evidence: options.evidence ? JSON.parse(options.evidence) : null, actor: options.actor ?? 'controller' });
      } finally { service.close(); }
    }
    case 'fresh-gate': {
      const service = await controller(options, { github: false, freshGate: true });
      try { return await service.runFreshGate({ taskId: options.task, actor: options.actor }); } finally { await service.dispose(); }
    }
    case 'review': {
      const service = await controller(options, { github: false });
      try { return service.recordReview({ taskId: options.task, candidateSha: options['candidate-sha'], reviewer: options.reviewer, verdict: options.verdict, findings: options.findings ?? '' }); } finally { service.close(); }
    }
    case 'reject': {
      const service = await controller(options, { github: false });
      try { return service.rejectApproval({ approvalId: options.approval, actor: options.actor, reason: options.reason }); } finally { service.close(); }
    }
    case 'retry': {
      const service = await controller(options, { github: false }); try { return service.retryTask({ taskId: options.task, actor: options.actor }); } finally { service.close(); }
    }
    case 'cancel': {
      const service = await controller(options, { github: false }); try { return service.cancelTask({ taskId: options.task, actor: options.actor }); } finally { service.close(); }
    }
    case 'confirm-stopped': {
      const service = await controller(options, { github: false });
      try { return service.confirmStopped({ taskId: options.task, actor: options.actor, stopped: options.stopped !== 'false', evidence: options.evidence ? JSON.parse(options.evidence) : null }); } finally { service.close(); }
    }
    case 'reconcile-effect': {
      const service = await controller(options);
      try { return await service.reconcileEffect({ taskId: options.task, effectKey: options['effect-key'], actor: options.actor, outcome: options.outcome ?? null }); } finally { service.close(); }
    }
    case 'tick': {
      const service = await controller(options);
      try { return await service.tick(); } finally { service.close(); }
    }
    default: throw new Error(usage());
  }
}

async function main() {
  const [area, action, ...rest] = process.argv.slice(2);
  if (!area || area === 'help' || area === '--help') { process.stdout.write(`${usage()}\n`); return; }
  const options = parseArguments(rest);
  if (area === 'runtime') {
    if (action !== 'attest') throw new Error(usage());
    if (!options.manifest) throw new Error('--manifest is required');
    const result = await new RuntimeService().attest({ manifestPath: options.manifest, configPath: options.config, evidencePath: options.evidence });
    const json = JSON.stringify(result, null, options.pretty ? 2 : 0);
    if (options.output) {
      await mkdir(path.dirname(path.resolve(options.output)), { recursive: true });
      await writeFile(options.output, `${json}\n`, { encoding: 'utf8', flag: 'wx' });
      process.stdout.write(`${JSON.stringify({ fingerprint: result.attestation.fingerprint, decision: result.attestation.decision, output: options.output })}\n`);
    } else process.stdout.write(`${json}\n`);
    return;
  }
  if (area === 'task') {
    process.stdout.write(`${JSON.stringify(await taskCommand(action, options), null, options.pretty ? 2 : 0)}\n`);
    return;
  }
  throw new Error(usage());
}

main().catch((error) => { process.stderr.write(`dga: ${error.code ?? 'error'}: ${error.message}\n`); process.exitCode = 1; });
