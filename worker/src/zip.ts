/**
 * Zero-dependency streaming ZIP writer (Store method + UTF-8 + Data Descriptor).
 * Streams files directly from Cloudflare R2 with constant ~64 KB memory usage.
 */

import { encodeContentDisposition, isMetaPath, sanitizeKey } from "./r2.js";
import type { KistaConfig } from "./types.js";

// Precomputed standard IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Update(crc: number, chunk: Uint8Array): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < chunk.length; i++) {
    c = CRC32_TABLE[(c ^ chunk[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

interface CentralDirEntry {
  nameBytes: Uint8Array;
  dosTime: number;
  dosDate: number;
  crc32: number;
  size: number;
  localHeaderOffset: number;
}

export interface ZipInputEntry {
  name: string;
  lastModified: Date;
  openStream: () => Promise<ReadableStream<Uint8Array> | null>;
}

const textEncoder = new TextEncoder();

function buildLocalHeader(nameBytes: Uint8Array, dosTime: number, dosDate: number): Uint8Array {
  const buf = new Uint8Array(30 + nameBytes.length);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x04034b50, true); // Local file header signature
  view.setUint16(4, 20, true);         // Version needed: 2.0
  view.setUint16(6, 0x0808, true);     // Flags: bit 3 (data descriptor) + bit 11 (UTF-8)
  view.setUint16(8, 0, true);          // Compression: 0 (Store)
  view.setUint16(10, dosTime, true);
  view.setUint16(12, dosDate, true);
  view.setUint32(14, 0, true);         // CRC-32 (in data descriptor)
  view.setUint32(18, 0, true);         // Compressed size (in data descriptor)
  view.setUint32(22, 0, true);         // Uncompressed size (in data descriptor)
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true);         // Extra field length
  buf.set(nameBytes, 30);
  return buf;
}

function buildDataDescriptor(crc: number, size: number): Uint8Array {
  const buf = new Uint8Array(16);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x08074b50, true); // Data descriptor signature
  view.setUint32(4, crc >>> 0, true);
  view.setUint32(8, size >>> 0, true);
  view.setUint32(12, size >>> 0, true);
  return buf;
}

function buildCentralDirectory(entries: CentralDirEntry[], cdOffset: number): Uint8Array {
  let cdSize = 0;
  for (const e of entries) {
    cdSize += 46 + e.nameBytes.length;
  }

  const out = new Uint8Array(cdSize + 22);
  const view = new DataView(out.buffer);
  let pos = 0;

  for (const e of entries) {
    view.setUint32(pos + 0, 0x02014b50, true); // Central directory signature
    view.setUint16(pos + 4, 20, true);         // Version made by
    view.setUint16(pos + 6, 20, true);         // Version needed
    view.setUint16(pos + 8, 0x0808, true);     // Flags: data descriptor + UTF-8
    view.setUint16(pos + 10, 0, true);         // Compression: Store
    view.setUint16(pos + 12, e.dosTime, true);
    view.setUint16(pos + 14, e.dosDate, true);
    view.setUint32(pos + 16, e.crc32 >>> 0, true);
    view.setUint32(pos + 20, e.size >>> 0, true);
    view.setUint32(pos + 24, e.size >>> 0, true);
    view.setUint16(pos + 28, e.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true);         // Extra len
    view.setUint16(pos + 32, 0, true);         // Comment len
    view.setUint16(pos + 34, 0, true);         // Disk start
    view.setUint16(pos + 36, 0, true);         // Internal attrs
    view.setUint32(pos + 38, 0, true);         // External attrs
    view.setUint32(pos + 42, e.localHeaderOffset >>> 0, true);
    out.set(e.nameBytes, pos + 46);
    pos += 46 + e.nameBytes.length;
  }

  // End of Central Directory (EOCD)
  view.setUint32(pos + 0, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true);            // Disk number
  view.setUint16(pos + 6, 0, true);            // CD start disk
  view.setUint16(pos + 8, entries.length, true);
  view.setUint16(pos + 10, entries.length, true);
  view.setUint32(pos + 12, cdSize >>> 0, true);
  view.setUint32(pos + 16, cdOffset >>> 0, true);
  view.setUint16(pos + 20, 0, true);           // Comment length

  return out;
}

export function createZipStream(entries: ZipInputEntry[]): ReadableStream<Uint8Array> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();

  (async () => {
    const writer = writable.getWriter();
    const centralDir: CentralDirEntry[] = [];
    let offset = 0;

    try {
      for (const entry of entries) {
        const stream = await entry.openStream();
        if (!stream) continue;

        const nameBytes = textEncoder.encode(entry.name);
        const { dosTime, dosDate } = toDosTimeDate(entry.lastModified);
        const localHeaderOffset = offset;

        const localHeader = buildLocalHeader(nameBytes, dosTime, dosDate);
        await writer.write(localHeader);
        offset += localHeader.length;

        let crc = 0;
        let size = 0;
        const reader = stream.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.length > 0) {
              crc = crc32Update(crc, value);
              size += value.length;
              await writer.write(value);
              offset += value.length;
            }
          }
        } finally {
          reader.releaseLock();
        }

        const dd = buildDataDescriptor(crc, size);
        await writer.write(dd);
        offset += dd.length;

        centralDir.push({
          nameBytes,
          dosTime,
          dosDate,
          crc32: crc,
          size,
          localHeaderOffset,
        });
      }

      const cdAndEocd = buildCentralDirectory(centralDir, offset);
      await writer.write(cdAndEocd);
      await writer.close();
    } catch (err) {
      await writer.abort(err);
    }
  })();

  return readable;
}

export async function serveFolderZip(
  bucket: R2Bucket,
  rawPrefix: string,
  config: KistaConfig
): Promise<Response> {
  const clean = sanitizeKey(rawPrefix);
  if (clean === null || !clean) {
    return Response.json(
      { error: "Specify a non-empty folder prefix to download as ZIP." },
      { status: 400 }
    );
  }
  if (isMetaPath(clean, config)) {
    return Response.json({ error: "Forbidden prefix." }, { status: 403 });
  }

  const prefix = clean.endsWith("/") ? clean : `${clean}/`;
  const folderName = prefix.replace(/\/+$/, "").split("/").pop() || "archive";

  // Pre-flight list to verify file count and total bytes
  const objects: Array<{ key: string; size: number; uploaded: Date }> = [];
  let totalBytes = 0;
  let cursor: string | undefined;

  do {
    const listed = await bucket.list({ prefix, limit: 1000, cursor });
    for (const obj of listed.objects) {
      if (obj.key.endsWith("/")) continue;
      if (isMetaPath(obj.key, config)) continue;
      objects.push({ key: obj.key, size: obj.size, uploaded: obj.uploaded });
      totalBytes += obj.size;

      if (objects.length > config.maxZipFiles) {
        return Response.json(
          {
            error: `Folder exceeds the maximum of ${config.maxZipFiles} files for ZIP download. Try downloading a subfolder.`,
            code: "TOO_MANY_FILES",
            limit: config.maxZipFiles,
          },
          { status: 413 }
        );
      }
      if (totalBytes > config.maxZipBytes) {
        const mb = Math.round(config.maxZipBytes / (1024 * 1024));
        return Response.json(
          {
            error: `Folder exceeds the maximum ZIP size of ${mb} MB. Try downloading a subfolder.`,
            code: "TOO_LARGE",
            limitBytes: config.maxZipBytes,
          },
          { status: 413 }
        );
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  if (objects.length === 0) {
    return Response.json({ error: "Folder is empty or not found." }, { status: 404 });
  }

  const entries: ZipInputEntry[] = objects.map((obj) => ({
    name: `${folderName}/${obj.key.slice(prefix.length)}`,
    lastModified: obj.uploaded,
    openStream: async () => {
      const res = await bucket.get(obj.key);
      return res?.body ?? null;
    },
  }));

  const zipStream = createZipStream(entries);
  const headers = new Headers();
  headers.set("Content-Type", "application/zip");
  headers.set("Content-Disposition", encodeContentDisposition("attachment", `${folderName}.zip`));
  headers.set("Cache-Control", "no-store");
  headers.set("X-Kista-Zip-Files", String(objects.length));
  headers.set("X-Kista-Zip-Bytes", String(totalBytes));

  return new Response(zipStream, { status: 200, headers });
}
