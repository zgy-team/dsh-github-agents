import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { assert, DgaError } from '../domain/errors.js';

const execFileAsync = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const REF = /^[A-Za-z0-9._/-]{1,200}$/;

async function defaultExec(command, args, options = {}) {
  try {
    const result = await execFileAsync(command, args, { windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...options });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  } catch (error) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', exitCode: typeof error.code === 'number' ? error.code : 1, code: error.code, message: error.message };
  }
}

function globRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i += 1;
        if (pattern[i + 1] === '/') { i += 1; out += '(?:.*/)?'; }
        else out += '.*';
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else out += /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
  }
  return new RegExp(`^${out}$`);
}

function assertSafeRef(ref) {
  assert(typeof ref === 'string' && REF.test(ref) && !ref.startsWith('-') && !ref.includes('..'), 'invalid_branch', 'unsafe base ref');
}

async function assertRegularTree(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    assert(entry.name !== '.git', 'worker_git_metadata_forbidden', 'worker output cannot introduce git metadata');
    const full = path.join(directory, entry.name);
    const info = await lstat(full);
    assert(!info.isSymbolicLink(), 'unsafe_worker_artifact', 'worker output contains a symbolic link');
    if (info.isDirectory()) await assertRegularTree(full);
    else assert(info.isFile(), 'unsafe_worker_artifact', 'worker output contains a non-regular file');
  }
}

/**
 * Controller-side git port. It never writes to the maintainer checkout: exports are
 * local clones, candidates are committed in a disposable clone, and only the new
 * commit object is fetched into the controller checkout's object database.
 */
export class GitWorkspace {
  constructor({ exec = defaultExec, git = 'git' } = {}) { this.exec = exec; this.git = git; }
  async _git(args, errorCode, options = {}) {
    const result = await this.exec(this.git, ['-c', 'core.autocrlf=false', ...args], options);
    if (result.exitCode !== 0) {
      const detail = `${result.stderr ?? result.stdout ?? result.message ?? ''}`.trim().slice(0, 2000);
      throw new DgaError(errorCode, `git ${args.find((a) => !a.startsWith('-') && a !== 'DGA Controller') ?? ''} failed (exit ${result.exitCode}): ${detail}`, { exitCode: result.exitCode });
    }
    return typeof result.stdout === 'string' ? result.stdout : result.stdout.toString('utf8');
  }
  async _cloneAt(workspaceDir, destination, baseSha) {
    await mkdir(path.dirname(destination), { recursive: true });
    await this._git(['clone', '--no-hardlinks', '--no-checkout', '--quiet', workspaceDir, destination], 'git_export_failed');
    await this._git(['-C', destination, 'checkout', '--detach', '--quiet', baseSha], 'git_export_failed');
  }
  async exportSource({ workspaceDir, baseRef, baseSha, destination }) {
    assert(typeof workspaceDir === 'string' && /^[A-Za-z]:[\\/]|^\//.test(workspaceDir), 'invalid_workspace', 'workspaceDir must be absolute');
    assert(path.isAbsolute(destination), 'invalid_workspace', 'export destination must be absolute');
    assertSafeRef(baseRef);
    const resolved = (await this._git(['-C', workspaceDir, 'rev-parse', '--verify', `${baseRef}^{commit}`], 'git_base_ref_unavailable')).trim();
    assert(SHA.test(resolved), 'git_base_ref_unavailable', 'base ref did not resolve to a commit');
    if (baseSha) assert(baseSha === resolved, 'base_sha_changed', 'configured base SHA differs from the resolved base commit');
    await this._cloneAt(workspaceDir, destination, resolved);
    // Source-only export: the worker receives no git objects, hooks, remotes or credentials.
    await rm(path.join(destination, '.git'), { recursive: true, force: true });
    return { baseSha: resolved, destination };
  }
  /** Export one immutable, already-frozen candidate for an authoritative gate. */
  async exportCandidate({ workspaceDir, candidateSha, destination }) {
    assert(typeof workspaceDir === 'string' && /^[A-Za-z]:[\\/]|^\//.test(workspaceDir), 'invalid_workspace', 'workspaceDir must be absolute');
    assert(path.isAbsolute(destination), 'invalid_workspace', 'export destination must be absolute');
    assert(SHA.test(candidateSha ?? ''), 'candidate_sha_required', 'exportCandidate requires a 40-character candidate SHA');
    await this._cloneAt(workspaceDir, destination, candidateSha);
    const resolved = (await this._git(['-C', destination, 'rev-parse', '--verify', 'HEAD^{commit}'], 'git_candidate_unavailable')).trim();
    assert(resolved === candidateSha, 'candidate_sha_mismatch', 'exported HEAD does not match the frozen candidate SHA');
    await rm(path.join(destination, '.git'), { recursive: true, force: true });
    return { candidateSha, destination };
  }
  async freezeCandidate({ workspaceDir, workerSource, baseSha, destination, message, filePolicy }) {
    assert(SHA.test(baseSha ?? ''), 'git_base_ref_unavailable', 'baseSha is required');
    await this._cloneAt(workspaceDir, destination, baseSha);
    await assertRegularTree(workerSource);
    // A clean checkout at baseSha is the candidate tree. Remove every entry
    // from it before copying so deletions performed by the worker are real
    // deletions in the candidate, not masked by stale tracked files.
    for (const entry of await readdir(destination)) {
      if (entry !== '.git') await rm(path.join(destination, entry), { recursive: true, force: true });
    }
    const entries = await readdir(workerSource, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      await cp(path.join(workerSource, entry.name), path.join(destination, entry.name), { recursive: true, force: true, errorOnExist: false, dereference: false });
    }
    await this._git(['-C', destination, 'add', '--all', '--', '.'], 'git_candidate_failed');
    const changed = (await this._git(['-C', destination, 'diff', '--cached', '--name-only', '-z', baseSha], 'git_candidate_failed')).split('\0').filter(Boolean).map((name) => name.replace(/\\/g, '/'));
    assert(changed.length > 0, 'candidate_empty', 'worker made no changes to the exported source');
    for (const name of changed) {
      assert(!name.startsWith('/') && !name.split('/').includes('..'), 'unsafe_worker_artifact', 'changed path escapes the source root');
      for (const pattern of filePolicy.deny ?? []) {
        assert(!globRegex(pattern).test(name), 'file_policy_denied', `changed file is denied by repository policy: ${name}`);
      }
    }
    assert(changed.length <= filePolicy.maxChangedFiles, 'file_policy_changed_files', `changed file count ${changed.length} exceeds ${filePolicy.maxChangedFiles}`);
    let bytes = 0;
    for (const name of changed) {
      try {
        const info = await lstat(path.join(destination, ...name.split('/')));
        if (info.isFile()) bytes += info.size;
        else assert(!info.isSymbolicLink(), 'unsafe_worker_artifact', 'worker output contains a symbolic link');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    assert(bytes <= filePolicy.maxBytes, 'file_policy_size', `changed bytes ${bytes} exceed ${filePolicy.maxBytes}`);
    await this._git(['-C', destination, '-c', 'user.name=DGA Controller', '-c', 'user.email=dga-controller@localhost', 'commit', '--no-verify', '--quiet', '-m', String(message).slice(0, 200)], 'git_candidate_failed');
    const candidateSha = (await this._git(['-C', destination, 'rev-parse', '--verify', 'HEAD^{commit}'], 'git_candidate_failed')).trim();
    const parent = (await this._git(['-C', destination, 'rev-parse', '--verify', 'HEAD^'], 'git_candidate_failed')).trim();
    assert(SHA.test(candidateSha) && parent === baseSha, 'candidate_parent_mismatch', 'candidate commit must be based directly on the exported base commit');
    // Fetch only the immutable candidate object into the controller checkout. The
    // working tree and user changes are untouched; no force flag is ever used.
    await this._git(['-C', workspaceDir, 'fetch', '--no-tags', '--quiet', destination, candidateSha], 'git_candidate_fetch_failed');
    await this._git(['-C', workspaceDir, 'cat-file', '-e', `${candidateSha}^{commit}`], 'git_candidate_fetch_failed');
    return { candidateSha, baseSha, changedFiles: changed, changedBytes: bytes };
  }
}
