import { availableParallelism } from 'node:os';
import { promisify } from 'node:util';
import { crc32 as zlibCrc32, deflateRaw, deflateRawSync } from 'node:zlib';

export type ZipEntry = { name: string; data: string | Uint8Array };

const deflateRawAsync = promisify(deflateRaw);

export function crc32(data: Uint8Array) {
  return zlibCrc32(data);
}

function dosDateTime(date: Date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
}

type PreparedZipInput = { name: Buffer; raw: Buffer };
type CompressedZipEntry = { name: Buffer; rawLength: number; compressed: Buffer; crc: number };

function prepareZipInputs(entries: ZipEntry[]): PreparedZipInput[] {
  if (!entries.length) throw new Error('ZIP requires at least one entry');
  const seen = new Set<string>();
  return entries.map(entry => {
    if (!entry.name || entry.name.includes('\0') || seen.has(entry.name)) throw new Error('Invalid or duplicate ZIP entry name');
    seen.add(entry.name);
    const name = Buffer.from(entry.name, 'utf8');
    const raw = typeof entry.data === 'string'
      ? Buffer.from(entry.data, 'utf8')
      : Buffer.isBuffer(entry.data)
        ? entry.data
        : Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    return { name, raw };
  });
}

function assembleZip(items: CompressedZipEntry[], now: Date): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  const stamp = dosDateTime(now);
  const flags = 0x0800; // UTF-8 file name (general purpose bit 11)
  for (const { name, rawLength, compressed, crc } of items) {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(rawLength, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, compressed);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(flags, 8);
    record.writeUInt16LE(8, 10);
    record.writeUInt16LE(stamp.time, 12);
    record.writeUInt16LE(stamp.date, 14);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(compressed.length, 20);
    record.writeUInt32LE(rawLength, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt16LE(0, 30);
    record.writeUInt16LE(0, 32);
    record.writeUInt16LE(0, 34);
    record.writeUInt16LE(0, 36);
    record.writeUInt32LE(0, 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, centralBuffer, end]);
}

// Minimal ZIP writer for already-in-memory Send All exports. It avoids a runtime dependency
// while setting UTF-8 general-purpose bit 11 on every entry so Chinese Windows file names work.
export function createZip(entries: ZipEntry[], now = new Date()): Buffer {
  const prepared = prepareZipInputs(entries);
  const compressed = prepared.map(({ name, raw }) => ({
    name,
    rawLength: raw.length,
    compressed: deflateRawSync(raw),
    crc: crc32(raw),
  }));
  return assembleZip(compressed, now);
}

/** Parallel async ZIP writer using libuv worker threads while preserving entry order and UTF-8 bit 11. */
export async function createZipAsync(
  entries: ZipEntry[],
  now = new Date(),
  options: { level?: number; concurrency?: number } = {},
): Promise<Buffer> {
  const prepared = prepareZipInputs(entries);
  const results = new Array<CompressedZipEntry>(prepared.length);
  const workerCount = Math.min(prepared.length, Math.max(1, options.concurrency ?? Math.max(4, availableParallelism())));
  const deflateOptions = options.level === undefined ? undefined : { level: options.level };
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= prepared.length) return;
      const { name, raw } = prepared[index];
      const [compressed, crc] = [await deflateRawAsync(raw, deflateOptions), crc32(raw)];
      results[index] = { name, rawLength: raw.length, compressed, crc };
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return assembleZip(results, now);
}
