import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { assert } from '../domain/errors.js';
import { jcsCanonicalize } from '../security/jcs.js';
import { PRIVATE_WORKER_ENVIRONMENT_NAMES } from '../security/windows-environment.js';

const SAFE_COMMAND_ID = /^[a-z][a-z0-9._-]{0,127}$/;
const DEFINITION_FIELDS = new Set(['id', 'executable', 'executableSha256', 'argv', 'cwd', 'env', 'timeoutMs', 'allowStdin']);
const REQUEST_FIELDS = new Set(['commandId', 'input', 'signal']);

async function verifyExecutable(executable, expectedSha256) {
  const canonical = await realpath(executable);
  const actualSha256 = createHash('sha256').update(await readFile(canonical)).digest('hex');
  return actualSha256 === expectedSha256;
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

export class CommandGateway {
  constructor({ workspaceRoot, commands, verifyExecutable: verifier = verifyExecutable }) {
    assert(typeof workspaceRoot === 'string' && path.isAbsolute(workspaceRoot), 'invalid_command_workspace', 'an absolute controller-approved workspace is required');
    assert(Array.isArray(commands) && commands.length > 0, 'invalid_command_registry', 'at least one fixed command is required');
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.verifier = verifier;
    this.commands = new Map();
    for (const definition of commands) {
      assert(definition && typeof definition === 'object' && !Array.isArray(definition), 'invalid_command_registry', 'command definition must be an object');
      assert(Object.keys(definition).every((key) => DEFINITION_FIELDS.has(key)), 'invalid_command_registry', 'unknown command definition field');
      assert(SAFE_COMMAND_ID.test(definition.id) && !this.commands.has(definition.id), 'invalid_command_registry', 'commandId must be safe and unique');
      assert(typeof definition.executable === 'string' && path.isAbsolute(definition.executable) && path.extname(definition.executable).toLowerCase() === '.exe', 'unsafe_launcher', 'a fixed absolute .exe is required');
      assert(/^[0-9a-f]{64}$/.test(definition.executableSha256), 'invalid_command_registry', 'command executable SHA-256 is required');
      assert(Array.isArray(definition.argv) && definition.argv.every((argument) => typeof argument === 'string' && !argument.includes('\0')), 'invalid_command_registry', 'fixed argv must contain strings without NUL');
      assert(typeof definition.cwd === 'string' && !path.isAbsolute(definition.cwd) && !definition.cwd.includes('\0'), 'invalid_command_registry', 'command cwd must be workspace-relative');
      const cwd = path.resolve(this.workspaceRoot, definition.cwd);
      assert(inside(this.workspaceRoot, cwd), 'invalid_command_registry', 'command cwd escapes its workspace');
      assert(Number.isInteger(definition.timeoutMs) && definition.timeoutMs > 0 && definition.timeoutMs <= 86400000, 'invalid_command_registry', 'command timeout is out of range');
      assert(definition.env && typeof definition.env === 'object' && !Array.isArray(definition.env), 'invalid_command_registry', 'an explicit fixed environment is required');
      const environmentNames = new Set();
      for (const [name, value] of Object.entries(definition.env)) {
        assert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && typeof value === 'string' && !value.includes('\0'), 'invalid_command_registry', 'unsafe command environment');
        const normalized = name.toUpperCase();
        assert(!PRIVATE_WORKER_ENVIRONMENT_NAMES.includes(normalized), 'invalid_command_registry', 'command definitions cannot override private worker paths or identity');
        assert(!environmentNames.has(normalized), 'invalid_command_registry', 'environment names must be unique on Windows');
        environmentNames.add(normalized);
      }
      this.commands.set(definition.id, Object.freeze({
        id: definition.id,
        executable: path.resolve(definition.executable),
        executableSha256: definition.executableSha256,
        argv: Object.freeze([...definition.argv]),
        cwd,
        env: Object.freeze({ ...definition.env }),
        timeoutMs: definition.timeoutMs,
        allowStdin: definition.allowStdin === true,
      }));
    }
  }

  async execute(request, workerLauncher) {
    assert(request && typeof request === 'object' && !Array.isArray(request), 'invalid_command_request', 'a command request is required');
    assert(Object.keys(request).every((key) => REQUEST_FIELDS.has(key)), 'argv_injection_rejected', 'only commandId, optional input and signal are accepted');
    const command = this.commands.get(request.commandId);
    assert(command, 'command_not_approved', 'unknown commandId');
    if (!command.allowStdin) assert(request.input === undefined, 'stdin_not_allowed', 'this command does not accept model-provided stdin');
    if (request.input !== undefined) assert(typeof request.input === 'string' && !request.input.includes('\0'), 'invalid_command_request', 'stdin must be text without NUL');
    assert(workerLauncher && typeof workerLauncher.run === 'function' && workerLauncher.isolationRevision, 'external_isolation_required', 'commands require a prepared external worker');
    let workspace;
    let cwd;
    let workerRoot;
    try {
      [workspace, cwd, workerRoot] = await Promise.all([realpath(this.workspaceRoot), realpath(command.cwd), realpath(workerLauncher.root)]);
    } catch {
      assert(false, 'workspace_unavailable', 'the approved workspace and prepared worker root must already exist');
    }
    assert(inside(workspace, cwd) && workspace === workerRoot, 'workspace_mismatch', 'command workspace must be the canonical prepared worker root');
    assert(await this.verifier(command.executable, command.executableSha256), 'command_integrity_mismatch', 'fixed command executable differs from the approved registry');
    const result = await workerLauncher.run({
      executable: command.executable,
      argv: [...command.argv],
      cwd,
      env: { ...command.env },
      input: request.input ?? '',
      timeoutMs: command.timeoutMs,
      signal: request.signal,
    });
    assert(/^[0-9a-f]{64}$/.test(result.launch?.launchDigest), 'isolation_evidence_unavailable', 'the isolation adapter must return the final environment launch digest');
    const commandDigest = createHash('sha256').update(jcsCanonicalize({ commandId: command.id, executableSha256: command.executableSha256, launchDigest: result.launch.launchDigest }), 'utf8').digest('hex');
    return { commandId: command.id, commandDigest, reportedOnly: true, result };
  }
}
