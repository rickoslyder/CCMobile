import { realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import {
  LIMITS,
  isNormalizedPathContained,
} from '@claude-code-mobile/shared';

export class PathAccessError extends Error {
  readonly code: string;

  constructor(message: string, code = 'PATH_ACCESS_DENIED') {
    super(message);
    this.name = 'PathAccessError';
    this.code = code;
  }
}

function canonicalizeRootSync(rawRoot: string): string {
  const abs = resolve(normalize(rawRoot));
  let probe = abs;
  while (true) {
    try {
      const real = realpathSync(probe);
      const tail = relative(probe, abs);
      return tail ? join(real, tail) : real;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) {
        return abs;
      }
      probe = parent;
    }
  }
}

async function resolveWithNearestExistingAncestor(absTarget: string): Promise<string> {
  let probe = absTarget;
  while (true) {
    try {
      const real = await realpath(probe);
      const tail = relative(probe, absTarget);
      return tail ? join(real, tail) : real;
    } catch (err) {
      const code = getErrnoCode(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
      const parent = dirname(probe);
      if (parent === probe) {
        return absTarget;
      }
      probe = parent;
    }
  }
}

function getErrnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

function assertValidRawPath(inputPath: string, operation: string): void {
  if (typeof inputPath !== 'string' || inputPath.length === 0 || inputPath.length > LIMITS.MAX_PATH_CHARS) {
    throw new PathAccessError(`Invalid path for ${operation}`, 'INVALID_PATH');
  }
  if (inputPath.includes('\0')) {
    throw new PathAccessError(`Path contains forbidden NUL byte for ${operation}`, 'INVALID_PATH');
  }
  if (!isAbsolute(inputPath)) {
    throw new PathAccessError(`Path must be absolute for ${operation}`, 'INVALID_PATH');
  }
}

export interface PathJail {
  readonly allowedRoots: readonly string[];
  isCanonicalPathAllowed(canonicalPath: string): boolean;
  resolveExistingPath(inputPath: string, operation: string): Promise<string>;
  resolveWritablePath(inputPath: string, operation: string): Promise<string>;
  resolveContainedSubpath(rootDir: string, relativeSubpath: string, operation: string): Promise<string>;
}

export function createPathJail(rawAllowedRoots: readonly string[]): PathJail {
  const uniqueRoots = new Set<string>();
  for (const rawRoot of rawAllowedRoots) {
    if (!rawRoot || rawRoot.includes('\0')) continue;
    uniqueRoots.add(canonicalizeRootSync(rawRoot));
  }
  const allowedRoots = Array.from(uniqueRoots);

  function isCanonicalPathAllowed(canonicalPath: string): boolean {
    if (!canonicalPath || canonicalPath.includes('\0')) {
      return false;
    }
    return allowedRoots.some((root) => isNormalizedPathContained(root, canonicalPath));
  }

  async function resolveExistingPath(inputPath: string, operation: string): Promise<string> {
    assertValidRawPath(inputPath, operation);
    const absTarget = resolve(normalize(inputPath));

    let canonicalTarget: string;
    try {
      canonicalTarget = await realpath(absTarget);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        // Still verify ancestor containment so callers cannot probe arbitrary outside paths
        const canonicalViaAncestor = await resolveWithNearestExistingAncestor(absTarget);
        if (!isCanonicalPathAllowed(canonicalViaAncestor)) {
          throw new PathAccessError(
            `Access denied: ${operation} not allowed for path outside permitted directories`
          );
        }
        throw new PathAccessError(`Target path does not exist for ${operation}`, 'NOT_FOUND');
      }
      throw new PathAccessError(`Access denied: unable to resolve path for ${operation}`);
    }

    if (!isCanonicalPathAllowed(canonicalTarget)) {
      throw new PathAccessError(
        `Access denied: ${operation} not allowed for path outside permitted directories`
      );
    }

    return canonicalTarget;
  }

  async function resolveWritablePath(inputPath: string, operation: string): Promise<string> {
    assertValidRawPath(inputPath, operation);
    const absTarget = resolve(normalize(inputPath));

    // Check if the leaf itself already exists (including as a dangling symlink)
    let targetStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      targetStat = await lstat(absTarget);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code !== 'ENOENT') {
        throw new PathAccessError(`Access denied: unable to inspect target for ${operation}`);
      }
    }

    if (targetStat?.isSymbolicLink()) {
      // Follow symlink strictly; reject dangling symlinks or any symlink targeting outside roots
      let realTarget: string;
      try {
        realTarget = await realpath(absTarget);
      } catch {
        throw new PathAccessError(
          `Access denied: ${operation} cannot write through dangling symlink`
        );
      }
      if (!isCanonicalPathAllowed(realTarget)) {
        throw new PathAccessError(
          `Access denied: ${operation} symlink escapes permitted directories`
        );
      }
      // Also verify parent directory itself is contained
      const realParent = await realpath(dirname(absTarget));
      if (!isCanonicalPathAllowed(realParent)) {
        throw new PathAccessError(
          `Access denied: ${operation} parent directory outside permitted directories`
        );
      }
      return realTarget;
    }

    const canonicalTarget = await resolveWithNearestExistingAncestor(absTarget);
    if (!isCanonicalPathAllowed(canonicalTarget)) {
      throw new PathAccessError(
        `Access denied: ${operation} not allowed for path outside permitted directories`
      );
    }

    return canonicalTarget;
  }

  async function resolveContainedSubpath(
    rootDir: string,
    relativeSubpath: string,
    operation: string
  ): Promise<string> {
    if (
      typeof relativeSubpath !== 'string' ||
      relativeSubpath.length === 0 ||
      relativeSubpath.length > LIMITS.MAX_PATH_CHARS ||
      relativeSubpath.includes('\0')
    ) {
      throw new PathAccessError(`Invalid relative path for ${operation}`, 'INVALID_PATH');
    }
    if (isAbsolute(relativeSubpath)) {
      throw new PathAccessError(`Subpath must be relative for ${operation}`, 'INVALID_PATH');
    }

    const canonicalRoot = await resolveExistingPath(rootDir, operation);
    const candidateAbs = resolve(canonicalRoot, relativeSubpath);
    const canonicalCandidate = await resolveWithNearestExistingAncestor(candidateAbs);

    if (!isNormalizedPathContained(canonicalRoot, canonicalCandidate)) {
      throw new PathAccessError(
        `Access denied: ${operation} path escapes project root`
      );
    }

    // If leaf is a symlink, verify its resolved target stays inside canonicalRoot
    try {
      const st = await lstat(candidateAbs);
      if (st.isSymbolicLink()) {
        const realLeaf = await realpath(candidateAbs);
        if (!isNormalizedPathContained(canonicalRoot, realLeaf)) {
          throw new PathAccessError(
            `Access denied: ${operation} symlink escapes project root`
          );
        }
        return realLeaf;
      }
    } catch (err) {
      if (err instanceof PathAccessError) throw err;
      const code = getErrnoCode(err);
      if (code !== 'ENOENT') {
        throw new PathAccessError(`Access denied: unable to inspect subpath for ${operation}`);
      }
    }

    return canonicalCandidate;
  }

  return {
    allowedRoots,
    isCanonicalPathAllowed,
    resolveExistingPath,
    resolveWritablePath,
    resolveContainedSubpath,
  };
}
