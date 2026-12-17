import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { assert } from '../domain/errors.js';

const SHA256 = /^[0-9a-f]{64}$/;

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  assert(relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)), 'path_outside_root', 'path escapes its declared root');
}

function verifyIntegrity(entry, bytes) {
  const integrity = entry.integrity;
  assert(integrity && integrity.algorithm === 'SHA256' && SHA256.test(integrity.hash), 'invalid_asar_integrity', 'an ASAR file must declare SHA-256 integrity');
  assert(Number.isInteger(integrity.blockSize) && integrity.blockSize > 0 && Array.isArray(integrity.blocks), 'invalid_asar_integrity', 'invalid ASAR block integrity');
  assert(integrity.blocks.length === Math.ceil(bytes.length / integrity.blockSize), 'invalid_asar_integrity', 'ASAR block count does not match file size');
  for (let offset = 0, index = 0; offset < bytes.length; offset += integrity.blockSize, index += 1) {
    assert(SHA256.test(integrity.blocks[index]) && sha256(bytes.subarray(offset, offset + integrity.blockSize)) === integrity.blocks[index], 'blocked_archive_integrity', 'ASAR block integrity mismatch');
  }
  assert(sha256(bytes) === integrity.hash, 'blocked_archive_integrity', 'ASAR file integrity mismatch');
}

function parseHeader(bytes) {
  assert(bytes.length >= 16 && bytes.readUInt32LE(0) === 4, 'invalid_asar', 'invalid ASAR size pickle');
  const headerSize = bytes.readUInt32LE(4);
  const jsonSize = bytes.readUInt32LE(12);
  assert(headerSize === 8 + Math.ceil(jsonSize / 4) * 4 && 16 + jsonSize <= bytes.length, 'invalid_asar', 'invalid ASAR header bounds');
  let header;
  try {
    header = JSON.parse(bytes.toString('utf8', 16, 16 + jsonSize));
  } catch (error) {
    assert(false, 'invalid_asar', 'ASAR header is not valid JSON', { cause: error.message });
  }
  assert(header && typeof header === 'object' && header.files && typeof header.files === 'object' && !Array.isArray(header.files), 'invalid_asar', 'ASAR root must be a directory');
  return { files: header.files, dataOffset: 8 + headerSize };
}

export class InstallationFiles {
  constructor(root, { maxBytes = 512 * 1024 * 1024, maxHeaderBytes = 16 * 1024 * 1024, maxFileBytes = 128 * 1024 * 1024, fileSystem = null } = {}) {
    this.root = path.resolve(root);
    this.fileSystem = fileSystem ?? (process.versions.electron ? createRequire(import.meta.url)('original-fs').promises : { open, realpath });
    this.maxBytes = maxBytes;
    this.maxHeaderBytes = maxHeaderBytes;
    this.maxFileBytes = maxFileBytes;
    this.archives = new Map();
  }

  async readRegular(candidate) {
    const canonicalPath = await this.fileSystem.realpath(candidate);
    inside(this.root, canonicalPath);
    const handle = await this.fileSystem.open(canonicalPath, 'r');
    try {
      const before = await handle.stat({ bigint: true });
      assert(before.isFile() && before.size <= BigInt(this.maxBytes), 'invalid_installation_file', 'installation reference must be a bounded regular file');
      const bytes = await handle.readFile();
      const after = await handle.stat({ bigint: true });
      assert(bytes.length === Number(before.size) && before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs, 'installation_file_changed', 'installation file changed during verification');
      return { bytes, canonicalPath, archive: null };
    } finally {
      await handle.close();
    }
  }

  async archive(archivePath) {
    if (!this.archives.has(archivePath)) {
      this.archives.set(archivePath, this.readRegular(archivePath).then(async (file) => {
        assert(file.bytes.length >= 16 && file.bytes.readUInt32LE(4) <= this.maxHeaderBytes, 'invalid_asar', 'ASAR header exceeds the configured limit or is truncated');
        return { ...file, header: parseHeader(file.bytes), archiveSha256: sha256(file.bytes) };
      }));
    }
    return this.archives.get(archivePath);
  }

  async read(relativePath) {
    assert(typeof relativePath === 'string' && relativePath.length > 0 && !path.isAbsolute(relativePath) && !relativePath.includes('\0'), 'invalid_installation_file', 'installation file path must be relative');
    const candidate = path.resolve(this.root, relativePath);
    inside(this.root, candidate);
    const segments = path.relative(this.root, candidate).split(path.sep);
    const archiveIndex = segments.findIndex((segment) => segment.toLowerCase().endsWith('.asar'));
    if (archiveIndex < 0 || archiveIndex === segments.length - 1) return this.readRegular(candidate);
    const archivePath = path.join(this.root, ...segments.slice(0, archiveIndex + 1));
    const archive = await this.archive(archivePath);
    const entryNames = segments.slice(archiveIndex + 1);
    let directory = archive.header;
    let entry;
    for (const name of entryNames) {
      assert(directory.files && typeof directory.files === 'object' && Object.hasOwn(directory.files, name), 'invalid_asar_path', 'ASAR file was not found');
      entry = directory.files[name];
      assert(entry && typeof entry === 'object' && !Array.isArray(entry) && entry.link === undefined, 'unsafe_asar_path', 'ASAR links are not accepted as verified files');
      directory = entry;
    }
    assert(Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.size <= this.maxFileBytes, 'invalid_asar_path', 'invalid or excessive ASAR file size');
    if (entry.unpacked === true) {
      const unpackedPath = path.join(`${archive.canonicalPath}.unpacked`, ...entryNames);
      const file = await this.readRegular(unpackedPath);
      assert(file.bytes.length === entry.size, 'invalid_asar_path', 'unpacked ASAR file size mismatch');
      verifyIntegrity(entry, file.bytes);
      return { ...file, archive: { path: archive.canonicalPath, sha256: archive.archiveSha256 } };
    }
    assert(typeof entry.offset === 'string' && /^\d+$/.test(entry.offset), 'invalid_asar_path', 'invalid ASAR file offset');
    const offset = BigInt(archive.header.dataOffset) + BigInt(entry.offset);
    assert(offset + BigInt(entry.size) <= BigInt(archive.bytes.length), 'invalid_asar_path', 'ASAR file exceeds the archive bounds');
    const bytes = archive.bytes.subarray(Number(offset), Number(offset) + entry.size);
    verifyIntegrity(entry, bytes);
    return {
      bytes,
      canonicalPath: path.join(archive.canonicalPath, ...entryNames),
      archive: { path: archive.canonicalPath, sha256: archive.archiveSha256 },
    };
  }
}
