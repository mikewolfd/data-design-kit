import { createReadStream } from 'node:fs';
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exactObjectField, isObject } from '../domain/exact';
import type { CatalogSnapshot, ExactBinding } from '../domain/types';
import { fail, LIMITS, sha256, ViewerError } from './catalog-store';
import { isHttpUrl, type RemoteParquetShardInput } from './hyparquet-shards';
import { representationFiles } from './read-binding';

export interface PinnedParquetShard {
  path: string;
  sha256?: string;
  footerSha256?: string;
  byteSize?: number;
  rowCount?: number;
  rowRange?: [number, number];
  skipRehash?: boolean;
}

export interface LockPinRecord {
  sha256?: string;
  footerSha256?: string;
  byteSize?: number;
  identities: Set<string>;
}

export interface ShardCacheEntry {
  statsKey: string;
  dirMtimes: Array<{ path: string; mtimeMs: number }>;
  shards: PinnedParquetShard[];
  admitted: boolean;
}

export type ResolvedVersionInput =
  | {
      kind: 'local';
      shards: PinnedParquetShard[];
      admitted: boolean;
      recordUri?: string;
    }
  | {
      kind: 'remote';
      remoteShards: RemoteParquetShardInput[];
      admitted: boolean;
    };

/** Native paths sort by UTF-8 bytes, including non-BMP Unicode names. */
export function parquetMemberInventorySha256(inventory: readonly [string, string, number][]): string {
  const ordered = [...inventory].sort((left, right) =>
    Buffer.compare(Buffer.from(left[0], 'utf8'), Buffer.from(right[0], 'utf8')));
  return sha256(JSON.stringify(ordered));
}

/** Read the bounded Parquet footer and trailer without scanning row groups. */
export async function readLocalParquetFooter(
  filePath: string,
  knownByteSize?: number,
): Promise<{ bytes: Buffer; byteSize: number }> {
  const fh = await open(filePath, 'r');
  try {
    const size = knownByteSize ?? (await fh.stat()).size;
    if (size < 12) {
      fail('integrity_mismatch', 'Local Parquet file is too small to contain a valid footer.', 409);
    }
    const trailer = Buffer.allocUnsafe(8);
    const { bytesRead: tRead } = await fh.read(trailer, 0, 8, size - 8);
    if (tRead !== 8 || trailer.subarray(4, 8).toString('ascii') !== 'PAR1') {
      fail('integrity_mismatch', 'Local Parquet file is missing PAR1 trailer.', 409);
    }
    const footerLen = trailer.readUInt32LE(0);
    const footerStart = size - 8 - footerLen;
    if (footerLen <= 0 || footerStart < 4 || footerLen > 64 * 1024 * 1024) {
      fail('integrity_mismatch', 'Local Parquet footer length is invalid.', 409);
    }
    const buf = Buffer.allocUnsafe(footerLen + 8);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, footerStart + offset);
      if (bytesRead <= 0) {
        fail('integrity_mismatch', 'Truncated read while verifying local Parquet footer.', 409);
      }
      offset += bytesRead;
    }
    return { bytes: buf, byteSize: size };
  } finally {
    await fh.close().catch(() => {});
  }
}

export async function readLocalParquetFooterSha256(filePath: string, knownByteSize?: number) {
  const { bytes, byteSize } = await readLocalParquetFooter(filePath, knownByteSize);
  return {
    footerSha256: sha256(bytes.subarray(0, -8)),
    footerTrailerSha256: sha256(bytes),
    byteSize,
  };
}

/** Verify that a local Parquet file matches its pinned footer SHA-256 digest. */
export async function verifyLocalParquetFooterPin(
  filePath: string,
  byteSize: number | undefined,
  expectedFooterSha256: string,
): Promise<void> {
  const norm = expectedFooterSha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(norm)) {
    fail('integrity_mismatch', 'Pinned Parquet footerSha256 must be a 64-hex digest.', 409);
  }
  const actual = await readLocalParquetFooterSha256(filePath, byteSize);
  if (norm !== actual.footerSha256 && norm !== actual.footerTrailerSha256) {
    fail('integrity_mismatch', 'Parquet footer bytes differ from pinned footerSha256.', 409);
  }
}

/** Check whether a resolved filesystem path stays within one of the configured root directories. */
export function isWithinRoots(resolvedPath: string, roots: readonly string[]): boolean {
  return roots.some((root) => resolvedPath === root || resolvedPath.startsWith(root + sep));
}

/** Resolve a local catalog or evidence path while enforcing permittedRoots containment. */
export async function resolvePermittedFile(
  rawLocationOrPath: string,
  catalogDirectory: string,
  permittedRoots: readonly string[],
): Promise<string> {
  let candidate: string;
  if (rawLocationOrPath.startsWith('file://')) {
    let parsed: URL;
    try {
      parsed = new URL(rawLocationOrPath);
    } catch {
      fail('binding_mismatch', 'Invalid file:// location URI in catalog representation.', 409);
    }
    if (parsed.protocol !== 'file:' || (parsed.hostname && parsed.hostname !== 'localhost'))
      fail('binding_mismatch', 'Only local file:// representation locations are supported.', 409);
    candidate = fileURLToPath(parsed);
  } else if (isAbsolute(rawLocationOrPath)) {
    candidate = rawLocationOrPath;
  } else {
    candidate = resolve(catalogDirectory, rawLocationOrPath);
  }
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    fail('evidence_refused', 'Referenced local file does not exist.', 404);
  }
  if (!isWithinRoots(real, permittedRoots))
    fail('evidence_refused', 'Referenced file is outside configured permittedRoots.', 409);
  const info = await stat(real);
  if (!info.isFile())
    fail('evidence_refused', 'Referenced path is not a regular file.', 409);
  return real;
}

/** Read a local file into memory up to an explicit byte budget and deadline. */
export async function readBoundedBytes(
  path: string,
  deadline: number,
  signal?: AbortSignal,
  cap = LIMITS.fileBytes,
): Promise<Buffer> {
  if (signal?.aborted) throw signal.reason ?? new ViewerError('deadline', 'Cancelled.', 408);
  if (Date.now() >= deadline) fail('owner_deadline', 'The owner read deadline elapsed.', 408);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, Math.max(1, deadline - Date.now()));
  const chunks: Buffer[] = [];
  let count = 0;
  try {
    for await (const part of createReadStream(path, {
      highWaterMark: 64 * 1024,
      signal: controller.signal,
    })) {
      const bytes = part as Buffer;
      count += bytes.length;
      if (count > cap)
        fail('evidence_budget', 'The selected owner evidence exceeds its byte budget.', 413);
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, count);
  } catch (error: any) {
    if (signal?.aborted) throw signal.reason ?? new ViewerError('deadline', 'Cancelled.', 408);
    if (controller.signal.aborted || Date.now() >= deadline)
      fail('owner_deadline', 'The owner read deadline elapsed.', 408);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** Walk a local Parquet representation directory while refusing symlinks and root escapes. */
export async function walkParquetTree(
  rootReal: string,
  currentDir: string,
  permittedRoots: readonly string[],
  out: Array<{ absPath: string; relPosix: string; mtimeMs: number; size: number }>,
  dirMtimes?: Array<{ path: string; mtimeMs: number }>,
): Promise<void> {
  if (dirMtimes) {
    const curStat = await stat(currentDir);
    dirMtimes.push({ path: currentDir, mtimeMs: curStat.mtimeMs });
  }
  const dir = await opendir(currentDir);
  try {
    for await (const entry of dir) {
      if (entry.name.startsWith('.')) continue;
      const joined = resolve(currentDir, entry.name);
      if (entry.isSymbolicLink() || (await lstat(joined)).isSymbolicLink()) {
        fail('integrity_mismatch', 'Symbolic link member is not permitted in Parquet directory.', 409);
      }
      let realEntry: string;
      try {
        realEntry = await realpath(joined);
      } catch {
        fail('integrity_mismatch', 'Broken symlink or unreadable member in Parquet directory.', 409);
      }
      if (!isWithinRoots(realEntry, [rootReal]) || !isWithinRoots(realEntry, permittedRoots)) {
        fail('integrity_mismatch', 'Parquet directory member escapes permitted directory boundary.', 409);
      }
      const st = await stat(realEntry);
      if (st.isDirectory()) {
        await walkParquetTree(rootReal, realEntry, permittedRoots, out, dirMtimes);
      } else if (st.isFile()) {
        const prefixLen = rootReal.endsWith(sep) ? rootReal.length : rootReal.length + 1;
        const relPosix = realEntry.slice(prefixLen).split(sep).join('/');
        out.push({ absPath: realEntry, relPosix, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
  } finally {
    await dir.close().catch(() => {});
  }
}

/** Resolve and integrity-verify local or remote Parquet shards for an admitted binding. */
export async function resolveVersionInputCached(options: {
  snapshot: CatalogSnapshot;
  binding: ExactBinding;
  lockSha256: string;
  lockPinsByPath: ReadonlyMap<string, LockPinRecord>;
  catalogDirectory: string;
  permittedRoots: readonly string[];
  shardCache: Map<string, ShardCacheEntry>;
  allowInsecureRemoteHttp?: boolean;
}): Promise<ResolvedVersionInput> {
  const { snapshot, binding, lockSha256, lockPinsByPath, catalogDirectory, permittedRoots, shardCache } =
    options;
  const version = snapshot.catalog.versions.find((v) => v.id === binding.versionId);
  const representation = snapshot.catalog.representations.find((r) => r.id === binding.representationId);
  if (!version || !representation || representation.version !== version.id) {
    fail('binding_mismatch', 'Version or representation is absent from catalog.', 409);
  }
  if (version.referenceDisclosure === 'withheld') {
    fail('binding_mismatch', 'Version reference is withheld and cannot be resolved.', 409);
  }
  if (representation.availability !== 'available' || version.retention !== 'present') {
    fail('binding_mismatch', 'Version or representation is not available for data reading.', 409);
  }

  const rawLoc = representation.location;
  const rawMembers = Array.isArray((representation as any).members)
    ? ((representation as any).members as Array<Record<string, any> | string>)
    : [];
  const remoteLoc = typeof rawLoc === 'string' && isHttpUrl(rawLoc);
  const memberUrls = rawMembers
    .map((m) => (typeof m === 'string' ? m : m?.location ?? m?.path))
    .filter((u): u is string => typeof u === 'string');
  const hasRemoteMember = memberUrls.some((u) => isHttpUrl(u));

  if (remoteLoc || hasRemoteMember) {
    if (memberUrls.length > 0 && !memberUrls.every((u) => isHttpUrl(u))) {
      fail('binding_mismatch', 'Remote representation cannot mix http(s) and local members.', 409);
    }
    const repFooterSha =
      typeof (representation as any).footerSha256 === 'string'
        ? ((representation as any).footerSha256 as string)
        : isObject(version.reference?.value) &&
            typeof exactObjectField(version.reference.value, 'footerSha256') === 'string'
          ? (exactObjectField(version.reference.value, 'footerSha256') as string)
          : undefined;
    const repEtag =
      typeof (representation as any).etag === 'string'
        ? ((representation as any).etag as string)
        : isObject(version.reference?.value) &&
            typeof exactObjectField(version.reference.value, 'etag') === 'string'
          ? (exactObjectField(version.reference.value, 'etag') as string)
          : undefined;
    // A live file can outgrow its cataloged row count.
    const pinned = representation.sourceMode !== 'live_external';
    const remoteShards: RemoteParquetShardInput[] =
      rawMembers.length > 0
        ? rawMembers.map((m) => {
            if (typeof m === 'string') return { url: m };
            const u = typeof m.location === 'string' ? m.location : String(m.path ?? '');
            return {
              url: u,
              ...(typeof m.byteSize === 'number' ? { byteSize: m.byteSize } : {}),
              ...(pinned && typeof m.rowCount === 'number' ? { rowCount: m.rowCount } : {}),
              ...(typeof m.sha256 === 'string' ? { sha256: m.sha256 } : {}),
              ...(typeof m.footerSha256 === 'string' ? { footerSha256: m.footerSha256 } : {}),
              ...(typeof m.etag === 'string' ? { etag: m.etag } : {}),
            };
          })
        : [
            {
              url: String(rawLoc),
              ...(typeof representation.byteSize === 'number' ? { byteSize: representation.byteSize } : {}),
              ...(pinned ? { rowCount: representation.rowCount, sha256: representationFiles(snapshot, representation)[0]?.sha256 } : {}),
              ...(repFooterSha ? { footerSha256: repFooterSha } : {}),
              ...(repEtag ? { etag: repEtag } : {}),
            },
          ];
    return { kind: 'remote', remoteShards, admitted: false };
  }

  if (typeof rawLoc !== 'string' || !rawLoc) {
    fail('binding_mismatch', 'Representation location is missing.', 409);
  }

  const cacheKey = `${version.id}\0${representation.id}\0${lockSha256}`;
  const cached = shardCache.get(cacheKey);
  if (cached) {
    let stillFresh = true;
    try {
      for (const dm of cached.dirMtimes) {
        const dStat = await stat(dm.path);
        if (!dStat.isDirectory() || dStat.mtimeMs !== dm.mtimeMs) {
          stillFresh = false;
          break;
        }
      }
      if (stillFresh) {
        const stats = await Promise.all(cached.shards.map((s) => stat(s.path)));
        const currentKey = stats
          .map((st, idx) => `${cached.shards[idx]!.path}:${st.mtimeMs}:${st.size}`)
          .join('|');
        if (currentKey === cached.statsKey) {
          return {
            kind: 'local',
            shards: cached.shards,
            admitted: cached.admitted,
          };
        }
      }
    } catch {
      stillFresh = false;
    }
    shardCache.delete(cacheKey);
  }

  let candidate: string;
  if (rawLoc.startsWith('file://')) {
    const parsed = new URL(rawLoc);
    if (parsed.protocol !== 'file:' || (parsed.hostname && parsed.hostname !== 'localhost')) {
      fail('binding_mismatch', 'Unsupported file URI host in representation.', 409);
    }
    candidate = fileURLToPath(parsed);
  } else if (isAbsolute(rawLoc)) {
    candidate = rawLoc;
  } else {
    candidate = resolve(catalogDirectory, rawLoc);
  }

  let realLoc: string;
  try {
    realLoc = await realpath(candidate);
  } catch {
    fail('evidence_refused', 'Referenced local Parquet path does not exist.', 404);
  }
  if (!isWithinRoots(realLoc, permittedRoots)) {
    fail('evidence_refused', 'Referenced Parquet path is outside configured permittedRoots.', 409);
  }
  const locStat = await stat(realLoc);

  const shards: PinnedParquetShard[] = [];
  const dirMtimes: Array<{ path: string; mtimeMs: number }> = [];
  const statsParts: string[] = [];

  if (locStat.isFile()) {
    const pin = lockPinsByPath.get(realLoc);
    const refObj = isObject(version.reference?.value) ? version.reference.value : undefined;
    const refVal =
      version.reference?.scheme === 'urn:ddk:version:local-file-sha256' ? refObj : undefined;
    const rawVerSha = refVal ? exactObjectField(refVal, 'sha256') : undefined;
    const verSha = typeof rawVerSha === 'string' ? rawVerSha : undefined;
    const rawFooterSha =
      pin?.footerSha256 ??
      (refObj && typeof exactObjectField(refObj, 'footerSha256') === 'string'
        ? (exactObjectField(refObj, 'footerSha256') as string)
        : typeof (representation as any).footerSha256 === 'string'
          ? ((representation as any).footerSha256 as string)
          : undefined);
    const rawVerLoc = (refVal ?? refObj) ? exactObjectField((refVal ?? refObj)!, 'location') : undefined;
    if (typeof rawVerLoc === 'string' && !isHttpUrl(rawVerLoc)) {
      const resolvedRefLoc = await resolvePermittedFile(rawVerLoc, catalogDirectory, permittedRoots);
      if (resolvedRefLoc !== realLoc) {
        fail(
          'binding_mismatch',
          'Representation location disagrees with version.reference location.',
          409,
        );
      }
    }
    const expectedSha = pin?.sha256 ?? verSha;
    if (!expectedSha && !rawFooterSha) {
      fail('integrity_mismatch', 'Parquet file lacks a pinned SHA-256 or footerSha256 in catalog or lock.', 409);
    }
    const expectedSize =
      pin?.byteSize ??
      (typeof representation.byteSize === 'number' ? representation.byteSize : undefined);
    if (expectedSize !== undefined && expectedSize !== locStat.size) {
      fail('integrity_mismatch', 'Parquet file byteSize disagrees with catalog pin.', 409);
    }
    if (rawFooterSha) {
      await verifyLocalParquetFooterPin(realLoc, locStat.size, rawFooterSha);
    }
    shards.push({
      path: realLoc,
      ...(expectedSha ? { sha256: expectedSha } : {}),
      ...(rawFooterSha ? { footerSha256: rawFooterSha } : {}),
      byteSize: locStat.size,
      ...(typeof representation.rowCount === 'number'
        ? { rowCount: representation.rowCount, rowRange: [0, representation.rowCount] as [number, number] }
        : {}),
    });
    statsParts.push(`${realLoc}:${locStat.mtimeMs}:${locStat.size}`);
  } else if (locStat.isDirectory()) {
    const walked: Array<{ absPath: string; relPosix: string; mtimeMs: number; size: number }> = [];
    await walkParquetTree(realLoc, realLoc, permittedRoots, walked, dirMtimes);
    walked.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));

    const actualByRel = new Map(walked.map((item) => [item.relPosix, item]));
    if (rawMembers.length > 0) {
      const seenRel = new Set<string>();
      const inventory: [string, string, number][] = [];
      for (const rawM of rawMembers) {
        if (typeof rawM === 'string') {
          fail('binding_mismatch', 'Local directory member must carry sha256 and path.', 409);
        }
        const rawMemPath = String(rawM.path ?? rawM.location ?? '');
        if (!rawMemPath || rawMemPath.startsWith('/') || rawMemPath.includes('..') || rawMemPath.includes('\\')) {
          fail('integrity_mismatch', `Invalid directory member relative path: ${rawMemPath}`, 409);
        }
        if (seenRel.has(rawMemPath)) {
          fail('binding_mismatch', `Duplicate directory member: ${rawMemPath}`, 409);
        }
        seenRel.add(rawMemPath);
        const found = actualByRel.get(rawMemPath);
        if (!found) {
          fail('integrity_mismatch', `Declared directory member is missing: ${rawMemPath}`, 409);
        }
        const mSha = typeof rawM.sha256 === 'string' ? rawM.sha256 : undefined;
        const mFooterSha = typeof rawM.footerSha256 === 'string' ? rawM.footerSha256 : undefined;
        const pin = lockPinsByPath.get(found.absPath);
        const expectedSha = pin?.sha256 ?? mSha;
        const expectedFooterSha = pin?.footerSha256 ?? mFooterSha;
        if ((!expectedSha && !expectedFooterSha) || (mSha && expectedSha && expectedSha !== mSha)) {
          fail('integrity_mismatch', `Directory member digest mismatch for ${rawMemPath}`, 409);
        }
        if (typeof rawM.byteSize === 'number' && rawM.byteSize !== found.size) {
          fail('integrity_mismatch', `Directory member byteSize mismatch for ${rawMemPath}`, 409);
        }
        if (expectedFooterSha) {
          await verifyLocalParquetFooterPin(found.absPath, found.size, expectedFooterSha);
        }
        shards.push({
          path: found.absPath,
          ...(expectedSha ? { sha256: expectedSha } : {}),
          ...(expectedFooterSha ? { footerSha256: expectedFooterSha } : {}),
          byteSize: found.size,
        });
        statsParts.push(`${found.absPath}:${found.mtimeMs}:${found.size}`);
        if (expectedSha) {
          inventory.push([rawMemPath, expectedSha, found.size]);
        }
      }
      const dirVal =
        version.reference?.scheme === 'urn:ddk:version:docspec-parquet-directory-sha256' &&
        isObject(version.reference?.value)
          ? version.reference.value
          : undefined;
      const dirDigest = dirVal ? exactObjectField(dirVal, 'sha256') : undefined;
      if (typeof dirDigest === 'string' && parquetMemberInventorySha256(inventory) !== dirDigest) {
        fail('integrity_mismatch', 'Directory member inventory SHA-256 disagrees with version pin.', 409);
      }
    } else {
      const parquetFiles = walked.filter((w) => extname(w.absPath).toLowerCase() === '.parquet');
      if (parquetFiles.length === 0) {
        fail('binding_mismatch', 'Version directory contains no Parquet files.', 409);
      }
      for (const pf of parquetFiles) {
        const pin = lockPinsByPath.get(pf.absPath);
        if (!pin) {
          fail('integrity_mismatch', `Unpinned shard in version directory: ${pf.relPosix}`, 409);
        }
        if (pin.byteSize !== undefined && pin.byteSize !== pf.size) {
          fail('integrity_mismatch', `Shard byteSize mismatch for ${pf.relPosix}`, 409);
        }
        if (pin.footerSha256) {
          await verifyLocalParquetFooterPin(pf.absPath, pf.size, pin.footerSha256);
        }
        shards.push({
          path: pf.absPath,
          ...(pin.sha256 ? { sha256: pin.sha256 } : {}),
          ...(pin.footerSha256 ? { footerSha256: pin.footerSha256 } : {}),
          byteSize: pf.size,
        });
        statsParts.push(`${pf.absPath}:${pf.mtimeMs}:${pf.size}`);
      }
    }
  } else {
    fail('evidence_refused', 'Representation location is neither a file nor directory.', 409);
  }

  const allPinnedInLock =
    shards.length > 0 &&
    shards.every((s) => {
      const pin = lockPinsByPath.get(s.path);
      if (!pin || pin.sha256 !== s.sha256) return false;
      if (pin.identities.size > 0) {
        return pin.identities.has(version.id) || pin.identities.has(representation.id);
      }
      return true;
    });

  if (shardCache.size >= 1024) {
    const oldest = shardCache.keys().next().value;
    if (oldest !== undefined) shardCache.delete(oldest);
  }
  shardCache.set(cacheKey, {
    statsKey: statsParts.join('|'),
    dirMtimes,
    shards,
    admitted: allPinnedInLock,
  });

  return { kind: 'local', shards, admitted: allPinnedInLock };
}
