import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

async function fsyncDirectoryBestEffort(dirPath: string): Promise<void> {
  let dirHandle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    dirHandle = await open(dirPath, 'r');
    await dirHandle.sync();
  } catch {
    // Some platforms/filesystems do not support fsync on directory FDs
  } finally {
    await dirHandle?.close().catch(() => {});
  }
}

/**
 * Crash-safe atomic JSON persistence:
 *   1. Ensure parent dir (0o700)
 *   2. Write serialized bytes to sibling tmp file (0o600)
 *   3. fsync file handle & close
 *   4. Atomic rename over target
 *   5. Best-effort parent directory fsync
 */
export async function atomicWriteJsonFile(
  filePath: string,
  data: unknown,
  mode = 0o600
): Promise<void> {
  const parentDir = dirname(filePath);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });

  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';

  let fileHandle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fileHandle = await open(tmpPath, 'wx', mode);
    await fileHandle.writeFile(payload, 'utf8');
    await fileHandle.sync();
    await fileHandle.close();
    fileHandle = null;

    await rename(tmpPath, filePath);
    await fsyncDirectoryBestEffort(parentDir);
  } catch (err) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function readValidatedJsonFile<T>(
  filePath: string,
  validator: (raw: unknown) => T | null,
  maxBytes: number
): Promise<T | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > maxBytes) {
      return null;
    }
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return validator(parsed);
  } catch {
    return null;
  }
}
