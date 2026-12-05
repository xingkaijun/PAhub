import { writeFileSync, mkdirSync, renameSync, unlinkSync, openSync, fsyncSync, closeSync, existsSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export function atomicWrite(file: string, content: string | Uint8Array) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  let renamed = false;
  try {
    const fd = openSync(temp, 'wx');
    try {
      if (typeof content === 'string') writeFileSync(fd, content, 'utf8');
      else writeFileSync(fd, content);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, file);
    renamed = true;
  } finally { if (!renamed && existsSync(temp)) unlinkSync(temp); }
}

/** Async atomic write using a single temp handle with datasync and guaranteed cleanup on failure. */
export async function atomicWriteAsync(file: string, content: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  let renamed = false;
  try {
    const handle = await open(temp, 'wx');
    try {
      await handle.writeFile(content, typeof content === 'string' ? 'utf8' : undefined);
      await handle.datasync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
    renamed = true;
  } finally {
    if (!renamed) await unlink(temp).catch(() => {});
  }
}
