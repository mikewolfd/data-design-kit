/**
 * External Lake Overlay and Dynamic Shard-Scoped Disjoint Union (ADR-016).
 */

export type PartitionBound = {
  min: string;
  max: string;
};

export type ExternalObservedDescriptor = {
  role: 'external-observed';
  name: string;
  source: string;
  footerSha256: string;
  statSig: string;
  etag?: string;
  partitionBounds: Record<string, PartitionBound>;
  columns: Array<{ name: string; type: string }>;
  indexing: {
    serenedb: {
      using: string;
      fields: string[];
      include: string[];
    };
  };
  contract?: Record<string, unknown>;
};

export type RemoteOverlayShard = {
  id: string;
  table: string;
  partitionBounds: Record<string, PartitionBound>;
  disjoint?: boolean;
};

export class ExternalOverlayError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(`[${code}] ${message}`);
    this.name = 'ExternalOverlayError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Validate external-observed dataset registration descriptor conforming to ADR-016.
 */
export function validateExternalObservedDescriptor(raw: unknown): ExternalObservedDescriptor {
  if (!raw || typeof raw !== 'object') {
    throw new ExternalOverlayError('invalid_descriptor', 'Descriptor must be a non-null object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.role !== 'external-observed') {
    throw new ExternalOverlayError('invalid_role', `Role must be 'external-observed', got '${String(obj.role)}'`);
  }
  if (typeof obj.name !== 'string' || !obj.name) {
    throw new ExternalOverlayError('invalid_name', 'Descriptor must contain a non-empty name');
  }
  if (typeof obj.source !== 'string' || !obj.source) {
    throw new ExternalOverlayError('invalid_source', 'Descriptor must contain a non-empty source path or URL');
  }
  if (typeof obj.footerSha256 !== 'string' || obj.footerSha256.length !== 64) {
    throw new ExternalOverlayError('invalid_footer_sha', 'Descriptor must contain a 64-char hex footerSha256');
  }
  if (typeof obj.statSig !== 'string' || !obj.statSig) {
    throw new ExternalOverlayError('invalid_stat_sig', 'Descriptor must contain a non-empty statSig');
  }

  const partitionBounds = (obj.partitionBounds as Record<string, PartitionBound>) || {};
  const columns = Array.isArray(obj.columns) ? (obj.columns as Array<{ name: string; type: string }>) : [];
  const indexing = (obj.indexing as ExternalObservedDescriptor['indexing']) || {
    serenedb: {
      using: 'inverted',
      fields: ['comment_text', 'title'],
      include: ['id', 'posted_date'],
    },
  };

  return {
    role: 'external-observed',
    name: obj.name,
    source: obj.source,
    footerSha256: obj.footerSha256,
    statSig: obj.statSig,
    etag: typeof obj.etag === 'string' ? obj.etag : undefined,
    partitionBounds,
    columns,
    indexing,
    contract: (obj.contract as Record<string, unknown>) || undefined,
  };
}

function tryParseNumeric(val: unknown): number | bigint | null {
  if (typeof val === 'number') return val;
  if (typeof val === 'bigint') return val;
  if (typeof val === 'string' && val.trim().length > 0) {
    if (/^-?\d+$/.test(val.trim())) {
      try {
        return BigInt(val.trim());
      } catch {
        return Number(val);
      }
    }
    const n = Number(val);
    if (!Number.isNaN(n)) return n;
  }
  return null;
}

function valueInRange(lv: string, min: string, max: string): boolean {
  const minNum = tryParseNumeric(min);
  const maxNum = tryParseNumeric(max);
  const lvNum = tryParseNumeric(lv);

  if (minNum !== null && maxNum !== null && lvNum !== null) {
    if (typeof minNum === 'bigint' || typeof maxNum === 'bigint' || typeof lvNum === 'bigint') {
      const bMin = BigInt(minNum);
      const bMax = BigInt(maxNum);
      const bLv = BigInt(lvNum);
      return bMin <= bLv && bLv <= bMax;
    }
    return (minNum as number) <= (lvNum as number) && (lvNum as number) <= (maxNum as number);
  }
  return min <= lv && lv <= max;
}

/**
 * Classify remote shards into disjoint vs overlapping sets based on local active partition values.
 */
export function classifyShards(
  remoteShards: readonly RemoteOverlayShard[],
  localPartitions: Readonly<Record<string, ReadonlySet<string>>>,
): { disjoint: RemoteOverlayShard[]; overlap: RemoteOverlayShard[] } {
  const disjoint: RemoteOverlayShard[] = [];
  const overlap: RemoteOverlayShard[] = [];

  for (const shard of remoteShards) {
    let isDisjoint = false;
    for (const [col, bound] of Object.entries(shard.partitionBounds)) {
      const localVals = localPartitions[col];
      if (localVals !== undefined && localVals.size > 0) {
        let colOverlaps = false;
        for (const lv of localVals) {
          if (valueInRange(lv, bound.min, bound.max)) {
            colOverlaps = true;
            break;
          }
        }
        if (!colOverlaps) {
          isDisjoint = true;
          break;
        }
      }
    }
    if (isDisjoint) {
      disjoint.push(shard);
    } else {
      overlap.push(shard);
    }
  }

  return { disjoint, overlap };
}

/**
 * Generate Dynamic Shard-Scoped Disjoint Union SQL query.
 * local_active ∪ remote_disjoint ∪ (remote_overlap \ local_keys)
 */
export function buildDisjointOverlaySql(options: {
  tableName: string;
  localActiveTable: string;
  remoteShards: readonly RemoteOverlayShard[];
  localKeys?: readonly string[];
  columns: readonly string[];
  columnAliases?: Readonly<Record<string, string>>;
  tombstoneCol?: string;
  keyColumn?: string;
}): string {
  const {
    localActiveTable,
    remoteShards,
    columns,
    columnAliases = {},
    tombstoneCol = 'is_tombstone',
    keyColumn = 'id',
  } = options;

  const localCols = columns.join(', ');
  const remoteCols = columns
    .map((col) => {
      const alias = columnAliases[col];
      return alias && alias !== col ? `${alias} AS ${col}` : col;
    })
    .join(', ');

  const tombFilter = tombstoneCol ? ` WHERE NOT ${tombstoneCol}` : '';
  const localSql = `SELECT ${localCols} FROM ${localActiveTable}${tombFilter}`;

  const disjointShards = remoteShards.filter((s) => s.disjoint === true);
  const overlapShards = remoteShards.filter((s) => s.disjoint !== true);

  const parts: string[] = [`(${localSql})`];

  for (const shard of disjointShards) {
    parts.push(`(SELECT ${remoteCols} FROM ${shard.table})`);
  }

  for (const shard of overlapShards) {
    const remoteKey = columnAliases[keyColumn] || keyColumn;
    const overlapSql = `SELECT ${remoteCols} FROM ${shard.table} r LEFT ANTI JOIN (SELECT ${keyColumn} FROM ${localActiveTable}) l ON r.${remoteKey} = l.${keyColumn}`;
    parts.push(`(${overlapSql})`);
  }

  return parts.join('\nUNION ALL\n');
}

/**
 * Upstream mutation precondition verification for HTTP Range/ETag guard.
 */
export function verifyUpstreamPrecondition(
  expectedEtag: string | undefined,
  currentEtag: string | undefined,
): { ok: true } | { ok: false; code: 'upstream_mutated'; statusCode: 412; message: string } {
  if (expectedEtag && currentEtag) {
    const cleanExpected = expectedEtag.replace(/^W\//, '').replace(/"/g, '').trim();
    const cleanCurrent = currentEtag.replace(/^W\//, '').replace(/"/g, '').trim();
    if (cleanExpected !== cleanCurrent) {
      return {
        ok: false,
        code: 'upstream_mutated',
        statusCode: 412,
        message: `Upstream shard mutated (expected ETag ${expectedEtag}, found ${currentEtag})`,
      };
    }
  }
  return { ok: true };
}
