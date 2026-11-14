/**
 * Source gaps, inventory reconciliation, and compact release-wide availability (ddk-251s).
 *
 * Offline/bounded structures, validators, and summary models for:
 * 1. Source inventory and checked gap records (expected vs observed), distinguishing
 *    all 10 canonical gap reasons (not_selected, failed_acquisition, incomplete_acquisition,
 *    retained_unpublished, publisher_omission, publisher_null, not_requested, unread,
 *    withheld, deleted) plus unknown denominator and valid empty states. Zero-acquired
 *    sources maintain clean inventory rows with no fabricated source version.
 * 2. Compact release-wide date and field availability summaries bound strictly to
 *    (catalogId, versionId, representationId, sourceVersion, measuredFields, scope,
 *    observationTime, totalRows), enforcing exclusive bucket reconciliation
 *    (placed + unplaced == totalRows), distinct unplaced states (missing_field, null_value,
 *    empty_text, unread_content, unplaceable_date), overlapping percentage refusal,
 *    and compact size bounds (<= 16 sample missing keys, <= 64 KiB payload).
 */

export const CANONICAL_GAP_REASONS = [
  'not_selected',
  'failed_acquisition',
  'incomplete_acquisition',
  'retained_unpublished',
  'publisher_omission',
  'publisher_null',
  'not_requested',
  'unread',
  'withheld',
  'deleted',
] as const;
export type CanonicalGapReason = (typeof CANONICAL_GAP_REASONS)[number];

export const OBSERVED_STATUSES = [
  'acquired',
  'valid_empty',
  ...CANONICAL_GAP_REASONS,
] as const;
export type ObservedStatus = (typeof OBSERVED_STATUSES)[number];

export const MAX_INLINE_SAMPLE_KEYS = 16;
export const MAX_SUMMARY_PAYLOAD_BYTES = 64 * 1024; // 64 KiB

export class SourceGapError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'SourceGapError';
    this.code = code;
  }
}

export class ContinuousCoverageRefusalError extends SourceGapError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'ContinuousCoverageRefusalError';
  }
}

export class FabricatedVersionRefusalError extends SourceGapError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'FabricatedVersionRefusalError';
  }
}

export class AvailabilityReconciliationError extends SourceGapError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'AvailabilityReconciliationError';
  }
}

export class OverlappingPercentageRefusalError extends SourceGapError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'OverlappingPercentageRefusalError';
  }
}

export class SizeBoundExceededError extends SourceGapError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'SizeBoundExceededError';
  }
}

export class UnitsMismatchError extends SourceGapError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'UnitsMismatchError';
  }
}

export function validateIso8601Instant(value: unknown): void {
  if (typeof value !== 'string' || !value.trim()) {
    throw new SourceGapError('GAP-INSTANT-INVALID', 'Observation time must be a non-empty ISO 8601 string.');
  }
  const date = new Date(value.trim());
  if (Number.isNaN(date.getTime())) {
    throw new SourceGapError('GAP-INSTANT-INVALID', `Invalid ISO 8601 instant: ${value}`);
  }
}

export interface SourceInventoryEntryInit {
  sourceId: string;
  editionOrPeriod: string;
  expectationSource: string;
  units: string;
  scope?: Record<string, unknown>;
  expectedCount?: number;
  isDenominatorUnknown?: boolean;
  minDate?: string;
  maxDate?: string;
  claimContinuousCoverage?: boolean;
}

export class SourceInventoryEntry {
  readonly sourceId: string;
  readonly editionOrPeriod: string;
  readonly expectationSource: string;
  readonly units: string;
  readonly scope: Record<string, unknown>;
  readonly expectedCount?: number;
  readonly isDenominatorUnknown: boolean;
  readonly minDate?: string;
  readonly maxDate?: string;
  readonly claimContinuousCoverage: boolean;

  constructor(init: SourceInventoryEntryInit) {
    if (!init.sourceId?.trim()) {
      throw new SourceGapError('GAP-SOURCE-ID-EMPTY', 'Source identifier must be non-empty.');
    }
    if (!init.editionOrPeriod?.trim()) {
      throw new SourceGapError('GAP-EDITION-PERIOD-EMPTY', 'Edition or period must be non-empty.');
    }
    if (!init.expectationSource?.trim()) {
      throw new SourceGapError('GAP-EXPECTATION-SOURCE-EMPTY', 'Expectation source must be non-empty.');
    }
    if (!init.units?.trim()) {
      throw new SourceGapError('GAP-UNITS-EMPTY', 'Units description must be non-empty.');
    }

    this.sourceId = init.sourceId.trim();
    this.editionOrPeriod = init.editionOrPeriod.trim();
    this.expectationSource = init.expectationSource.trim();
    this.units = init.units.trim();
    this.scope = init.scope ? { ...init.scope } : {};
    this.isDenominatorUnknown = Boolean(init.isDenominatorUnknown);
    this.minDate = init.minDate;
    this.maxDate = init.maxDate;
    this.claimContinuousCoverage = Boolean(init.claimContinuousCoverage);

    if (this.isDenominatorUnknown) {
      if (init.expectedCount !== undefined && init.expectedCount !== null) {
        throw new SourceGapError(
          'GAP-UNKNOWN-DENOMINATOR-HAS-COUNT',
          `Source ${this.sourceId}: expectedCount must be undefined when denominator is declared unknown.`,
        );
      }
      this.expectedCount = undefined;
    } else if (init.expectedCount !== undefined && init.expectedCount !== null) {
      if (init.expectedCount < 0) {
        throw new SourceGapError('GAP-EXPECTED-COUNT-NEGATIVE', 'Expected count cannot be negative.');
      }
      this.expectedCount = init.expectedCount;
    }

    if (this.claimContinuousCoverage) {
      if (this.isDenominatorUnknown) {
        throw new ContinuousCoverageRefusalError(
          'GAP-UNKNOWN-DENOMINATOR-CONTINUOUS',
          `Source ${this.sourceId}: Continuous coverage cannot be claimed when expected denominator is unknown.`,
        );
      }
      if (this.minDate !== undefined || this.maxDate !== undefined) {
        throw new ContinuousCoverageRefusalError(
          'GAP-MIN-MAX-NOT-CONTINUOUS',
          `Source ${this.sourceId}: Earliest (${this.minDate}) and latest (${this.maxDate}) dates ` +
            'cannot establish continuous or release-wide coverage without discrete expectation enumeration.',
        );
      }
    }
  }

  toJSON(): Record<string, unknown> {
    return {
      sourceId: this.sourceId,
      editionOrPeriod: this.editionOrPeriod,
      expectationSource: this.expectationSource,
      units: this.units,
      scope: this.scope,
      ...(this.expectedCount !== undefined ? { expectedCount: this.expectedCount } : {}),
      isDenominatorUnknown: this.isDenominatorUnknown,
      ...(this.minDate ? { minDate: this.minDate } : {}),
      ...(this.maxDate ? { maxDate: this.maxDate } : {}),
      claimContinuousCoverage: this.claimContinuousCoverage,
    };
  }
}

export interface SourceObservationInit {
  sourceId: string;
  editionOrPeriod: string;
  observedStatus: ObservedStatus | string;
  observedCount?: number;
  sourceVersion?: string | null;
  units?: string;
  observationTime?: string;
  contentDigest?: string | null;
  evidenceUri?: string | null;
  receiptId?: string | null;
  nextRoute?: string | null;
}

export class SourceObservation {
  readonly sourceId: string;
  readonly editionOrPeriod: string;
  readonly observedStatus: string;
  readonly observedCount: number;
  readonly sourceVersion: string | null;
  readonly units: string;
  readonly observationTime: string;
  readonly contentDigest: string | null;
  readonly evidenceUri: string | null;
  readonly receiptId: string | null;
  readonly nextRoute: string | null;

  constructor(init: SourceObservationInit) {
    if (!init.sourceId?.trim()) {
      throw new SourceGapError('GAP-SOURCE-ID-EMPTY', 'Source identifier must be non-empty.');
    }
    if (!init.editionOrPeriod?.trim()) {
      throw new SourceGapError('GAP-EDITION-PERIOD-EMPTY', 'Edition or period must be non-empty.');
    }
    if (!OBSERVED_STATUSES.includes(init.observedStatus as ObservedStatus)) {
      throw new SourceGapError(
        'GAP-OBSERVED-STATUS-INVALID',
        `Observed status '${init.observedStatus}' not in approved statuses: ${[...OBSERVED_STATUSES].sort().join(', ')}`,
      );
    }
    const count = init.observedCount ?? 0;
    if (count < 0) {
      throw new SourceGapError('GAP-OBSERVED-COUNT-NEGATIVE', 'Observed count cannot be negative.');
    }

    // Invariant: 0-count sources must not fabricate a source_version!
    if (count === 0 && init.sourceVersion && init.sourceVersion.trim()) {
      throw new FabricatedVersionRefusalError(
        'GAP-FABRICATED-VERSION-REFUSED',
        `Source ${init.sourceId}: Sources with 0 acquired count must stay clean inventory rows without fabricated source version.`,
      );
    }

    if (init.observationTime) {
      validateIso8601Instant(init.observationTime);
    }

    this.sourceId = init.sourceId.trim();
    this.editionOrPeriod = init.editionOrPeriod.trim();
    this.observedStatus = init.observedStatus;
    this.observedCount = count;
    this.sourceVersion = init.sourceVersion ?? null;
    this.units = init.units?.trim() || 'records';
    this.observationTime = init.observationTime || new Date().toISOString();
    this.contentDigest = init.contentDigest ?? null;
    this.evidenceUri = init.evidenceUri ?? null;
    this.receiptId = init.receiptId ?? null;
    this.nextRoute = init.nextRoute ?? null;
  }

  toJSON(): Record<string, unknown> {
    return {
      sourceId: this.sourceId,
      editionOrPeriod: this.editionOrPeriod,
      observedStatus: this.observedStatus,
      observedCount: this.observedCount,
      sourceVersion: this.sourceVersion,
      units: this.units,
      observationTime: this.observationTime,
      contentDigest: this.contentDigest,
      evidenceUri: this.evidenceUri,
      receiptId: this.receiptId,
      nextRoute: this.nextRoute,
    };
  }
}

export interface SourceGapRecordInit {
  sourceId: string;
  editionOrPeriod: string;
  reason: string;
  observedCount: number;
  units: string;
  expectationSource: string;
  observationTime: string;
  expectedCount?: number | null;
  evidence?: string | null;
  nextRoute?: string | null;
  scope?: Record<string, unknown>;
  isValidEmpty?: boolean;
  isDenominatorUnknown?: boolean;
}

export class SourceGapRecord {
  readonly sourceId: string;
  readonly editionOrPeriod: string;
  readonly reason: string;
  readonly expectedCount?: number | null;
  readonly observedCount: number;
  readonly units: string;
  readonly expectationSource: string;
  readonly observationTime: string;
  readonly evidence?: string | null;
  readonly nextRoute?: string | null;
  readonly scope: Record<string, unknown>;
  readonly isValidEmpty: boolean;
  readonly isDenominatorUnknown: boolean;

  constructor(init: SourceGapRecordInit) {
    if (!init.sourceId?.trim()) {
      throw new SourceGapError('GAP-SOURCE-ID-EMPTY', 'Source identifier must be non-empty.');
    }
    if (!init.editionOrPeriod?.trim()) {
      throw new SourceGapError('GAP-EDITION-PERIOD-EMPTY', 'Edition or period must be non-empty.');
    }
    const allApproved = [...CANONICAL_GAP_REASONS, 'valid_empty'];
    if (!allApproved.includes(init.reason as any)) {
      throw new SourceGapError(
        'GAP-REASON-INVALID',
        `Gap reason '${init.reason}' not in canonical reasons: ${allApproved.sort().join(', ')}`,
      );
    }
    validateIso8601Instant(init.observationTime);

    this.sourceId = init.sourceId.trim();
    this.editionOrPeriod = init.editionOrPeriod.trim();
    this.reason = init.reason;
    this.expectedCount = init.expectedCount;
    this.observedCount = init.observedCount;
    this.units = init.units;
    this.expectationSource = init.expectationSource;
    this.observationTime = init.observationTime;
    this.evidence = init.evidence ?? null;
    this.nextRoute = init.nextRoute ?? null;
    this.scope = init.scope ? { ...init.scope } : {};
    this.isValidEmpty = Boolean(init.isValidEmpty);
    this.isDenominatorUnknown = Boolean(init.isDenominatorUnknown);
  }

  toJSON(): Record<string, unknown> {
    return {
      sourceId: this.sourceId,
      editionOrPeriod: this.editionOrPeriod,
      reason: this.reason,
      expectedCount: this.expectedCount ?? null,
      observedCount: this.observedCount,
      units: this.units,
      expectationSource: this.expectationSource,
      observationTime: this.observationTime,
      evidence: this.evidence,
      nextRoute: this.nextRoute,
      scope: this.scope,
      isValidEmpty: this.isValidEmpty,
      isDenominatorUnknown: this.isDenominatorUnknown,
    };
  }
}

export function computeSourceGaps(
  expected: readonly SourceInventoryEntry[],
  observed: readonly SourceObservation[],
): SourceGapRecord[] {
  const obsMap = new Map<string, SourceObservation>();
  for (const obs of observed) {
    const key = `${obs.sourceId}::${obs.editionOrPeriod}`;
    obsMap.set(key, obs);
  }

  const gapRecords: SourceGapRecord[] = [];
  const nowIso = new Date().toISOString();

  for (const exp of expected) {
    const key = `${exp.sourceId}::${exp.editionOrPeriod}`;
    const obs = obsMap.get(key);

    if (!obs) {
      if (exp.isDenominatorUnknown) {
        gapRecords.push(
          new SourceGapRecord({
            sourceId: exp.sourceId,
            editionOrPeriod: exp.editionOrPeriod,
            reason: 'not_selected',
            expectedCount: null,
            observedCount: 0,
            units: exp.units,
            expectationSource: exp.expectationSource,
            observationTime: nowIso,
            scope: exp.scope,
            isDenominatorUnknown: true,
          }),
        );
      } else {
        gapRecords.push(
          new SourceGapRecord({
            sourceId: exp.sourceId,
            editionOrPeriod: exp.editionOrPeriod,
            reason: 'not_selected',
            expectedCount: exp.expectedCount ?? null,
            observedCount: 0,
            units: exp.units,
            expectationSource: exp.expectationSource,
            observationTime: nowIso,
            scope: exp.scope,
          }),
        );
      }
      continue;
    }

    // Units mismatch check
    if (obs.units !== exp.units) {
      throw new UnitsMismatchError(
        'GAP-UNITS-MISMATCH',
        `Source ${exp.sourceId}: Expected units '${exp.units}' do not match observed units '${obs.units}'.`,
      );
    }

    if (obs.observedStatus === 'valid_empty') {
      gapRecords.push(
        new SourceGapRecord({
          sourceId: exp.sourceId,
          editionOrPeriod: exp.editionOrPeriod,
          reason: 'valid_empty',
          expectedCount: exp.expectedCount ?? null,
          observedCount: 0,
          units: exp.units,
          expectationSource: exp.expectationSource,
          observationTime: obs.observationTime || nowIso,
          evidence: obs.evidenceUri,
          nextRoute: obs.nextRoute,
          scope: exp.scope,
          isValidEmpty: true,
        }),
      );
    } else if (CANONICAL_GAP_REASONS.includes(obs.observedStatus as any)) {
      gapRecords.push(
        new SourceGapRecord({
          sourceId: exp.sourceId,
          editionOrPeriod: exp.editionOrPeriod,
          reason: obs.observedStatus,
          expectedCount: exp.expectedCount ?? null,
          observedCount: obs.observedCount,
          units: exp.units,
          expectationSource: exp.expectationSource,
          observationTime: obs.observationTime || nowIso,
          evidence: obs.evidenceUri,
          nextRoute: obs.nextRoute,
          scope: exp.scope,
        }),
      );
    } else if (obs.observedStatus === 'acquired') {
      if (exp.expectedCount !== undefined && exp.expectedCount !== null && obs.observedCount < exp.expectedCount) {
        gapRecords.push(
          new SourceGapRecord({
            sourceId: exp.sourceId,
            editionOrPeriod: exp.editionOrPeriod,
            reason: 'incomplete_acquisition',
            expectedCount: exp.expectedCount,
            observedCount: obs.observedCount,
            units: exp.units,
            expectationSource: exp.expectationSource,
            observationTime: obs.observationTime || nowIso,
            evidence: obs.evidenceUri,
            nextRoute: obs.nextRoute,
            scope: exp.scope,
          }),
        );
      }
    }
  }

  return gapRecords;
}

export interface FieldAvailabilityCountsInit {
  fieldName: string;
  totalRows: number;
  placedRows: number;
  unplacedRows: number;
  nullValueCount?: number;
  emptyTextCount?: number;
  unreadContentCount?: number;
  missingFieldCount?: number;
  unplaceableDateCount?: number;
}

export class FieldAvailabilityCounts {
  readonly fieldName: string;
  readonly totalRows: number;
  readonly placedRows: number;
  readonly unplacedRows: number;
  readonly nullValueCount: number;
  readonly emptyTextCount: number;
  readonly unreadContentCount: number;
  readonly missingFieldCount: number;
  readonly unplaceableDateCount: number;

  constructor(init: FieldAvailabilityCountsInit) {
    if (init.totalRows < 0 || init.placedRows < 0 || init.unplacedRows < 0) {
      throw new AvailabilityReconciliationError('AVAILABILITY-COUNT-NEGATIVE', 'Counts cannot be negative.');
    }

    if (init.placedRows + init.unplacedRows !== init.totalRows) {
      throw new AvailabilityReconciliationError(
        'AVAILABILITY-RECONCILIATION-FAILED',
        `Field ${init.fieldName}: placed (${init.placedRows}) + unplaced (${init.unplacedRows}) != total (${init.totalRows}).`,
      );
    }

    const nulls = init.nullValueCount ?? 0;
    const empty = init.emptyTextCount ?? 0;
    const unread = init.unreadContentCount ?? 0;
    const missing = init.missingFieldCount ?? 0;
    const unplaceable = init.unplaceableDateCount ?? 0;
    const subTotal = nulls + empty + unread + missing + unplaceable;

    if (subTotal !== init.unplacedRows) {
      throw new AvailabilityReconciliationError(
        'AVAILABILITY-UNPLACED-RECONCILIATION-FAILED',
        `Field ${init.fieldName}: unplaced breakdown sum (${subTotal}) != unplacedRows (${init.unplacedRows}).`,
      );
    }

    this.fieldName = init.fieldName;
    this.totalRows = init.totalRows;
    this.placedRows = init.placedRows;
    this.unplacedRows = init.unplacedRows;
    this.nullValueCount = nulls;
    this.emptyTextCount = empty;
    this.unreadContentCount = unread;
    this.missingFieldCount = missing;
    this.unplaceableDateCount = unplaceable;
  }

  toJSON(): Record<string, unknown> {
    return {
      fieldName: this.fieldName,
      totalRows: this.totalRows,
      placedRows: this.placedRows,
      unplacedRows: this.unplacedRows,
      nullValueCount: this.nullValueCount,
      emptyTextCount: this.emptyTextCount,
      unreadContentCount: this.unreadContentCount,
      missingFieldCount: this.missingFieldCount,
      unplaceableDateCount: this.unplaceableDateCount,
    };
  }
}

export interface DateAvailabilityDimensionInit {
  dimensionId: string;
  dateField: string;
  granularity: string;
  totalRows: number;
  placedRows: number;
  unplacedRows: number;
  buckets: Record<string, number>;
  overlapping?: boolean;
  unplaceableDateCount?: number;
  notes?: string[];
}

export class DateAvailabilityDimension {
  readonly dimensionId: string;
  readonly dateField: string;
  readonly granularity: string;
  readonly totalRows: number;
  readonly placedRows: number;
  readonly unplacedRows: number;
  readonly buckets: Record<string, number>;
  readonly overlapping: boolean;
  readonly unplaceableDateCount: number;
  readonly notes: string[];

  constructor(init: DateAvailabilityDimensionInit) {
    if (init.totalRows < 0 || init.placedRows < 0 || init.unplacedRows < 0) {
      throw new AvailabilityReconciliationError('AVAILABILITY-COUNT-NEGATIVE', 'Counts cannot be negative.');
    }

    if (init.placedRows + init.unplacedRows !== init.totalRows) {
      throw new AvailabilityReconciliationError(
        'AVAILABILITY-RECONCILIATION-FAILED',
        `Dimension ${init.dimensionId}: placed (${init.placedRows}) + unplaced (${init.unplacedRows}) != total (${init.totalRows}).`,
      );
    }

    const bucketSum = Object.values(init.buckets).reduce((sum, n) => sum + n, 0);
    const overlapping = Boolean(init.overlapping);

    if (!overlapping) {
      if (bucketSum !== init.placedRows) {
        throw new AvailabilityReconciliationError(
          'AVAILABILITY-BUCKET-SUM-MISMATCH',
          `Dimension ${init.dimensionId}: sum of exclusive buckets (${bucketSum}) != placed rows (${init.placedRows}).`,
        );
      }
    } else {
      for (const [bucketKey, count] of Object.entries(init.buckets)) {
        if (count > init.totalRows) {
          throw new AvailabilityReconciliationError(
            'AVAILABILITY-BUCKET-OVERFLOW',
            `Dimension ${init.dimensionId} bucket ${bucketKey} count (${count}) exceeds total rows (${init.totalRows}).`,
          );
        }
      }
    }

    this.dimensionId = init.dimensionId;
    this.dateField = init.dateField;
    this.granularity = init.granularity;
    this.totalRows = init.totalRows;
    this.placedRows = init.placedRows;
    this.unplacedRows = init.unplacedRows;
    this.buckets = { ...init.buckets };
    this.overlapping = overlapping;
    this.unplaceableDateCount = init.unplaceableDateCount ?? 0;
    this.notes = init.notes ? [...init.notes] : [];
  }

  distinctRecordPercentage(): number {
    if (this.overlapping) {
      const bucketSum = Object.values(this.buckets).reduce((sum, n) => sum + n, 0);
      throw new OverlappingPercentageRefusalError(
        'AVAILABILITY-OVERLAPPING-PERCENTAGE-REFUSED',
        `Dimension ${this.dimensionId} has overlapping categories (bucket sum ${bucketSum}); ` +
          'overlapping counts cannot claim to represent a percentage of distinct records.',
      );
    }
    if (this.totalRows === 0) return 0.0;
    return (this.placedRows / this.totalRows) * 100.0;
  }

  toJSON(): Record<string, unknown> {
    return {
      dimensionId: this.dimensionId,
      dateField: this.dateField,
      granularity: this.granularity,
      totalRows: this.totalRows,
      placedRows: this.placedRows,
      unplacedRows: this.unplacedRows,
      buckets: this.buckets,
      overlapping: this.overlapping,
      unplaceableDateCount: this.unplaceableDateCount,
      notes: this.notes,
    };
  }
}

export interface AvailabilitySummaryInit {
  catalogId: string;
  versionId: string;
  representationId: string;
  sourceVersion: string;
  observationTime: string;
  totalRows: number;
  scope: string;
  measuredFields: string[];
  fieldAvailability: Record<string, FieldAvailabilityCounts>;
  dateAvailability: Record<string, DateAvailabilityDimension>;
  sampleMissingKeys?: string[];
  notes?: string[];
}

export class AvailabilitySummary {
  readonly catalogId: string;
  readonly versionId: string;
  readonly representationId: string;
  readonly sourceVersion: string;
  readonly observationTime: string;
  readonly totalRows: number;
  readonly scope: string;
  readonly measuredFields: string[];
  readonly fieldAvailability: Record<string, FieldAvailabilityCounts>;
  readonly dateAvailability: Record<string, DateAvailabilityDimension>;
  readonly sampleMissingKeys: string[];
  readonly notes: string[];

  constructor(init: AvailabilitySummaryInit) {
    if (!init.catalogId?.trim()) {
      throw new SourceGapError('AVAILABILITY-CATALOG-ID-EMPTY', 'catalogId must be non-empty.');
    }
    if (!init.versionId?.trim()) {
      throw new SourceGapError('AVAILABILITY-VERSION-ID-EMPTY', 'versionId must be non-empty.');
    }
    if (!init.representationId?.trim()) {
      throw new SourceGapError('AVAILABILITY-REPRESENTATION-ID-EMPTY', 'representationId must be non-empty.');
    }
    if (init.totalRows < 0) {
      throw new AvailabilityReconciliationError('AVAILABILITY-COUNT-NEGATIVE', 'totalRows cannot be negative.');
    }
    validateIso8601Instant(init.observationTime);

    const missingKeys = init.sampleMissingKeys ?? [];
    if (missingKeys.length > MAX_INLINE_SAMPLE_KEYS) {
      throw new SizeBoundExceededError(
        'AVAILABILITY-SAMPLE-KEYS-EXCEEDED',
        `sampleMissingKeys contains ${missingKeys.length} items; maximum allowed inline is ${MAX_INLINE_SAMPLE_KEYS}.`,
      );
    }

    this.catalogId = init.catalogId.trim();
    this.versionId = init.versionId.trim();
    this.representationId = init.representationId.trim();
    this.sourceVersion = init.sourceVersion ?? '';
    this.observationTime = init.observationTime;
    this.totalRows = init.totalRows;
    this.scope = init.scope ?? '';
    this.measuredFields = [...init.measuredFields];
    this.fieldAvailability = { ...init.fieldAvailability };
    this.dateAvailability = { ...init.dateAvailability };
    this.sampleMissingKeys = [...missingKeys];
    this.notes = init.notes ? [...init.notes] : [];

    this.validateSizeBounds();
  }

  validateSizeBounds(): void {
    const rawJson = JSON.stringify(this.toJSON());
    const byteSize = Buffer.byteLength(rawJson, 'utf-8');
    if (byteSize > MAX_SUMMARY_PAYLOAD_BYTES) {
      throw new SizeBoundExceededError(
        'AVAILABILITY-PAYLOAD-TOO-LARGE',
        `Summary serialized payload is ${byteSize} bytes, exceeding the ${MAX_SUMMARY_PAYLOAD_BYTES} byte budget.`,
      );
    }
  }

  toJSON(): Record<string, unknown> {
    const fieldObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(this.fieldAvailability)) {
      fieldObj[k] = v.toJSON();
    }
    const dateObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(this.dateAvailability)) {
      dateObj[k] = v.toJSON();
    }
    return {
      catalogId: this.catalogId,
      versionId: this.versionId,
      representationId: this.representationId,
      sourceVersion: this.sourceVersion,
      observationTime: this.observationTime,
      totalRows: this.totalRows,
      scope: this.scope,
      measuredFields: this.measuredFields,
      fieldAvailability: fieldObj,
      dateAvailability: dateObj,
      sampleMissingKeys: this.sampleMissingKeys,
      notes: this.notes,
    };
  }

  static fromJSON(data: Record<string, any>): AvailabilitySummary {
    const fieldMap: Record<string, FieldAvailabilityCounts> = {};
    for (const [k, v] of Object.entries(data.fieldAvailability ?? {})) {
      fieldMap[k] = new FieldAvailabilityCounts(v as FieldAvailabilityCountsInit);
    }
    const dateMap: Record<string, DateAvailabilityDimension> = {};
    for (const [k, v] of Object.entries(data.dateAvailability ?? {})) {
      dateMap[k] = new DateAvailabilityDimension(v as DateAvailabilityDimensionInit);
    }
    return new AvailabilitySummary({
      catalogId: data.catalogId,
      versionId: data.versionId,
      representationId: data.representationId,
      sourceVersion: data.sourceVersion,
      observationTime: data.observationTime,
      totalRows: data.totalRows,
      scope: data.scope,
      measuredFields: data.measuredFields ?? [],
      fieldAvailability: fieldMap,
      dateAvailability: dateMap,
      sampleMissingKeys: data.sampleMissingKeys ?? [],
      notes: data.notes ?? [],
    });
  }
}
