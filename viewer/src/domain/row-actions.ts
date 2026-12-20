/**
 * Typed compound-key row actions, provenance, and join explanations (ddk-pi9u).
 *
 * Pure validators and builders for version-scoped rowActions:
 * 1. Typed compound-key parameter binding (integer, number, string, date, timestamp, boolean)
 *    with composite scope requirements (e.g. congress + session + roll_number or docket_id + document_id),
 *    exact-number representation ({"$number": ...} preserving large integers > 2^53 - 1 such
 *    as 9007199254740993), refusing missing keys or stale context rather than broadening queries.
 * 2. Action targets:
 *    - inspect_row: point lookup by primary/compound key.
 *    - related_rows: parameterized recipe lookup targeting related datasets.
 *    - open_source_witness: bound to exact source URI, source version, SHA-256 digest,
 *      and locator semantics (strictly distinguishing PDF text offsets vs PDF byte offsets
 *      vs XML/Clerk pointers).
 *    - explain_join: exposing contributing record identities, matching rule ID/expression,
 *      and explicit decision/uncertainty rather than claiming a shared hash or concept alone
 *      proves a join.
 * 3. Outcome classification (singular, multiple, missing, unresolved, interrupted, withheld, refused).
 */

import { compareExactNumbers, decodeExactBinary, decodeHexBytes, encodeBase64Bytes, exactObjectField, isExactNumber } from './exact';
import { exactDateDays, sameMoment, timestampTick } from './temporal';
import type { ExactObject } from './types';

export { isExactNumber };

export const MAX_SAFE_INTEGER = 9007199254740991; // 2^53 - 1
export const MIN_SAFE_INTEGER = -9007199254740991;

export const SUPPORTED_PARAMETER_TYPES = ['integer', 'number', 'string', 'date', 'timestamp', 'boolean', 'binary'] as const;
export type ParameterType = (typeof SUPPORTED_PARAMETER_TYPES)[number];

export const SUPPORTED_ACTION_KINDS = ['inspect_row', 'follow_relationship', 'related_rows', 'open_source_witness', 'explain_join'] as const;
export type ActionKind = (typeof SUPPORTED_ACTION_KINDS)[number];

export const SUPPORTED_LOCATOR_KINDS = [
  'pdf_text_offset',
  'pdf_byte_offset',
  'xml_element_pointer',
  'clerk_pointer',
  'json_pointer',
  'text_span',
] as const;
export type LocatorKind = (typeof SUPPORTED_LOCATOR_KINDS)[number];

export const SUPPORTED_RENDITIONS = ['pdf', 'xml', 'html', 'json', 'text'] as const;
export type Rendition = (typeof SUPPORTED_RENDITIONS)[number];

export const OUTCOME_STATUSES = [
  'singular',
  'multiple',
  'missing',
  'unresolved',
  'interrupted',
  'withheld',
  'refused',
] as const;
export type OutcomeStatus = (typeof OUTCOME_STATUSES)[number];

export const JOIN_DECISIONS = ['confirmed', 'inferred', 'uncertain', 'ambiguous', 'refused'] as const;
export type JoinDecision = (typeof JOIN_DECISIONS)[number];

const DATE_PATTERN = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;

export class RowActionError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'RowActionError';
    this.code = code;
  }
}

export class MissingCompositeScopeError extends RowActionError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'MissingCompositeScopeError';
  }
}

export class StaleContextRefusalError extends RowActionError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'StaleContextRefusalError';
  }
}

export class ExactTypeMismatchError extends RowActionError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'ExactTypeMismatchError';
  }
}

export class LocatorSemanticsError extends RowActionError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'LocatorSemanticsError';
  }
}

export class JoinProvenanceRefusalError extends RowActionError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'JoinProvenanceRefusalError';
  }
}

export function parseExactNumber(value: unknown): bigint | number | string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ExactTypeMismatchError('ACTION-EXACT-NUMBER-INVALID', `Non-finite number: ${value}`);
    }
    return value;
  }
  if (typeof value === 'bigint') {
    return value;
  }
  if (isExactNumber(value)) {
    return parseExactNumber(value.$number);
  }
  if (typeof value === 'string') {
    const cleaned = value.trim();
    if (!/^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(cleaned)) {
      throw new ExactTypeMismatchError('ACTION-EXACT-NUMBER-INVALID', `Invalid numeric string: ${value}`);
    }
    if (/^-?[0-9]+$/.test(cleaned)) {
      try {
        const bi = BigInt(cleaned);
        if (bi <= BigInt(MAX_SAFE_INTEGER) && bi >= BigInt(MIN_SAFE_INTEGER)) {
          return Number(bi);
        }
        return bi;
      } catch {
        return cleaned;
      }
    }
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : cleaned;
  }
  throw new ExactTypeMismatchError('ACTION-EXACT-NUMBER-INVALID', `Cannot interpret ${typeof value} as exact number: ${String(value)}`);
}

export function formatExactNumber(value: bigint | number | string | { $number: string }): { $number: string } {
  if (isExactNumber(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    return { $number: value.toString() };
  }
  if (typeof value === 'number') {
    return { $number: value.toString() };
  }
  if (typeof value === 'string') {
    const cleaned = value.trim();
    if (!/^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(cleaned)) {
      throw new ExactTypeMismatchError('ACTION-EXACT-NUMBER-INVALID', `Invalid numeric lexeme string: ${value}`);
    }
    return { $number: cleaned };
  }
  throw new ExactTypeMismatchError('ACTION-EXACT-NUMBER-INVALID', `Cannot format ${typeof value} as exact number`);
}

export interface RowActionContextInit {
  datasetId: string;
  versionId: string;
  representationId: string;
  releaseId?: string;
}

export class RowActionContext {
  readonly datasetId: string;
  readonly versionId: string;
  readonly representationId: string;
  readonly releaseId?: string;

  constructor(init: RowActionContextInit) {
    if (!init.datasetId?.trim()) {
      throw new RowActionError('ACTION-CONTEXT-INVALID', 'datasetId cannot be empty.');
    }
    if (!init.versionId?.trim()) {
      throw new RowActionError('ACTION-CONTEXT-INVALID', 'versionId cannot be empty.');
    }
    if (!init.representationId?.trim()) {
      throw new RowActionError('ACTION-CONTEXT-INVALID', 'representationId cannot be empty.');
    }
    this.datasetId = init.datasetId.trim();
    this.versionId = init.versionId.trim();
    this.representationId = init.representationId.trim();
    this.releaseId = init.releaseId?.trim();
  }

  matches(other: RowActionContext): boolean {
    if (
      this.datasetId !== other.datasetId ||
      this.versionId !== other.versionId ||
      this.representationId !== other.representationId
    ) {
      return false;
    }
    if (this.releaseId !== undefined && other.releaseId !== undefined) {
      return this.releaseId === other.releaseId;
    }
    return true;
  }

  toJSON(): Record<string, unknown> {
    return {
      datasetId: this.datasetId,
      versionId: this.versionId,
      representationId: this.representationId,
      ...(this.releaseId ? { releaseId: this.releaseId } : {}),
    };
  }
}

export interface ParameterDeclarationInit {
  name: string;
  type: ParameterType;
  required?: boolean;
  description?: string;
}

export class ParameterDeclaration {
  readonly name: string;
  readonly type: ParameterType;
  readonly required: boolean;
  readonly description: string;

  constructor(init: ParameterDeclarationInit) {
    if (!init.name?.trim()) {
      throw new RowActionError('ACTION-PARAM-NAME-EMPTY', 'Parameter name must be non-empty.');
    }
    if (!SUPPORTED_PARAMETER_TYPES.includes(init.type)) {
      throw new RowActionError(
        'ACTION-PARAM-TYPE-INVALID',
        `Parameter ${init.name}: type '${init.type}' not supported. Must be one of ${[...SUPPORTED_PARAMETER_TYPES].sort().join(', ')}`,
      );
    }
    this.name = init.name.trim();
    this.type = init.type;
    this.required = init.required !== false;
    this.description = init.description ?? '';
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      type: this.type,
      required: this.required,
      description: this.description,
    };
  }
}

export interface CompositeScopeRequirementInit {
  name: string;
  requiredKeys: readonly string[];
  description?: string;
}

export class CompositeScopeRequirement {
  readonly name: string;
  readonly requiredKeys: readonly string[];
  readonly description: string;

  constructor(init: CompositeScopeRequirementInit) {
    if (!init.name?.trim()) {
      throw new RowActionError('ACTION-SCOPE-NAME-EMPTY', 'Scope name must be non-empty.');
    }
    if (!init.requiredKeys || init.requiredKeys.length < 2) {
      throw new RowActionError(
        'ACTION-SCOPE-KEYS-TOO-FEW',
        `Composite scope ${init.name} must declare at least 2 required keys.`,
      );
    }
    const set = new Set(init.requiredKeys);
    if (set.size !== init.requiredKeys.length) {
      throw new RowActionError(
        'ACTION-SCOPE-KEYS-DUPLICATE',
        `Composite scope ${init.name} contains duplicate keys: ${init.requiredKeys.join(', ')}`,
      );
    }
    this.name = init.name.trim();
    this.requiredKeys = [...init.requiredKeys];
    this.description = init.description ?? '';
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      requiredKeys: this.requiredKeys,
      description: this.description,
    };
  }
}

export interface SourceLocatorInit {
  kind: LocatorKind;
  rendition: Rendition;
  startChar?: number;
  endChar?: number;
  startByte?: number;
  endByte?: number;
  xpath?: string;
  elementId?: string;
  pointer?: string;
  details?: Record<string, unknown>;
}

export class SourceLocator {
  readonly kind: LocatorKind;
  readonly rendition: Rendition;
  readonly startChar?: number;
  readonly endChar?: number;
  readonly startByte?: number;
  readonly endByte?: number;
  readonly xpath?: string;
  readonly elementId?: string;
  readonly pointer?: string;
  readonly details: Record<string, unknown>;

  constructor(init: SourceLocatorInit) {
    if (!SUPPORTED_LOCATOR_KINDS.includes(init.kind)) {
      throw new LocatorSemanticsError(
        'ACTION-LOCATOR-KIND-INVALID',
        `Locator kind '${init.kind}' not recognized. Must be one of ${[...SUPPORTED_LOCATOR_KINDS].sort().join(', ')}`,
      );
    }
    if (!SUPPORTED_RENDITIONS.includes(init.rendition)) {
      throw new LocatorSemanticsError(
        'ACTION-RENDITION-INVALID',
        `Rendition '${init.rendition}' not recognized. Must be one of ${[...SUPPORTED_RENDITIONS].sort().join(', ')}`,
      );
    }

    // STRICT INVARIANT: PDF text offsets are NOT PDF byte offsets!
    if (init.kind === 'pdf_text_offset') {
      if (init.startByte !== undefined || init.endByte !== undefined) {
        throw new LocatorSemanticsError(
          'ACTION-LOCATOR-SEMANTICS-CONFUSION',
          "kind='pdf_text_offset' indexes character spans in extracted UTF-8 text, " +
            'not byte positions in raw PDF bytes. startByte/endByte must be undefined.',
        );
      }
      if (init.startChar === undefined || init.endChar === undefined) {
        throw new LocatorSemanticsError(
          'ACTION-LOCATOR-OFFSETS-MISSING',
          'pdf_text_offset requires startChar and endChar.',
        );
      }
      if (init.startChar < 0 || init.endChar < init.startChar) {
        throw new LocatorSemanticsError(
          'ACTION-LOCATOR-OFFSETS-INVALID',
          `Invalid character offset span: [${init.startChar}, ${init.endChar}]`,
        );
      }
    } else if (init.kind === 'pdf_byte_offset') {
      if (init.startChar !== undefined || init.endChar !== undefined) {
        throw new LocatorSemanticsError(
          'ACTION-LOCATOR-SEMANTICS-CONFUSION',
          "kind='pdf_byte_offset' indexes raw file byte positions, not character offsets. " +
            'startChar/endChar must be undefined.',
        );
      }
      if (init.startByte === undefined || init.endByte === undefined) {
        throw new LocatorSemanticsError(
          'ACTION-LOCATOR-BYTES-MISSING',
          'pdf_byte_offset requires startByte and endByte.',
        );
      }
      if (init.startByte < 0 || init.endByte < init.startByte) {
        throw new LocatorSemanticsError(
          'ACTION-LOCATOR-BYTES-INVALID',
          `Invalid byte offset span: [${init.startByte}, ${init.endByte}]`,
        );
      }
    } else if (init.kind === 'clerk_pointer') {
      if (!init.details?.vote_id || !init.details?.member_id) {
        throw new LocatorSemanticsError(
          'ACTION-CLERK-POINTER-INCOMPLETE',
          "clerk_pointer requires 'vote_id' and 'member_id' in details.",
        );
      }
    }

    this.kind = init.kind;
    this.rendition = init.rendition;
    this.startChar = init.startChar;
    this.endChar = init.endChar;
    this.startByte = init.startByte;
    this.endByte = init.endByte;
    this.xpath = init.xpath;
    this.elementId = init.elementId;
    this.pointer = init.pointer;
    this.details = init.details ? { ...init.details } : {};
  }

  toJSON(): Record<string, unknown> {
    return {
      kind: this.kind,
      rendition: this.rendition,
      ...(this.startChar !== undefined ? { startChar: this.startChar } : {}),
      ...(this.endChar !== undefined ? { endChar: this.endChar } : {}),
      ...(this.startByte !== undefined ? { startByte: this.startByte } : {}),
      ...(this.endByte !== undefined ? { endByte: this.endByte } : {}),
      ...(this.xpath ? { xpath: this.xpath } : {}),
      ...(this.elementId ? { elementId: this.elementId } : {}),
      ...(this.pointer ? { pointer: this.pointer } : {}),
      details: this.details,
    };
  }
}

export interface ContributingRecordInit {
  datasetId: string;
  versionId: string;
  recordKey: Record<string, unknown>;
}

export class ContributingRecord {
  readonly datasetId: string;
  readonly versionId: string;
  readonly recordKey: Record<string, unknown>;

  constructor(init: ContributingRecordInit) {
    if (!init.datasetId?.trim()) {
      throw new RowActionError('ACTION-CONTRIBUTING-DATASET-EMPTY', 'datasetId required.');
    }
    if (!init.versionId?.trim()) {
      throw new RowActionError('ACTION-CONTRIBUTING-VERSION-EMPTY', 'versionId required.');
    }
    if (!init.recordKey || Object.keys(init.recordKey).length === 0) {
      throw new RowActionError('ACTION-CONTRIBUTING-KEY-EMPTY', 'recordKey must be non-empty.');
    }
    this.datasetId = init.datasetId.trim();
    this.versionId = init.versionId.trim();
    this.recordKey = { ...init.recordKey };
  }

  toJSON(): Record<string, unknown> {
    return {
      datasetId: this.datasetId,
      versionId: this.versionId,
      recordKey: this.recordKey,
    };
  }
}

export interface JoinExplanationInit {
  contributingRecords: readonly ContributingRecord[];
  ruleId: string;
  ruleExpression: string;
  decision: JoinDecision;
  uncertaintyReason?: string;
  sharedConcept?: string;
  sharedHash?: string;
}

export class JoinExplanation {
  readonly contributingRecords: readonly ContributingRecord[];
  readonly ruleId: string;
  readonly ruleExpression: string;
  readonly decision: JoinDecision;
  readonly uncertaintyReason?: string;
  readonly sharedConcept?: string;
  readonly sharedHash?: string;

  constructor(init: JoinExplanationInit) {
    // STRICT INVARIANT: A shared hash or shared concept alone does NOT explain a join!
    if (!init.ruleId?.trim()) {
      throw new JoinProvenanceRefusalError(
        'ACTION-JOIN-RULE-REQUIRED',
        'A shared hash or shared concept alone does not explain a join; an explicit ruleId is required.',
      );
    }
    if (!init.ruleExpression?.trim()) {
      throw new JoinProvenanceRefusalError(
        'ACTION-JOIN-RULE-EXPRESSION-REQUIRED',
        'A shared hash or shared concept alone does not explain a join; an explicit ruleExpression is required.',
      );
    }
    if (!JOIN_DECISIONS.includes(init.decision)) {
      throw new JoinProvenanceRefusalError(
        'ACTION-JOIN-DECISION-INVALID',
        `decision '${init.decision}' not in approved decisions: ${[...JOIN_DECISIONS].sort().join(', ')}`,
      );
    }
    if (['uncertain', 'ambiguous', 'refused'].includes(init.decision) && !init.uncertaintyReason?.trim()) {
      throw new JoinProvenanceRefusalError(
        'ACTION-JOIN-UNCERTAINTY-REASON-REQUIRED',
        `Join decision '${init.decision}' requires an explicit uncertaintyReason.`,
      );
    }
    if (!init.contributingRecords || init.contributingRecords.length === 0) {
      throw new JoinProvenanceRefusalError(
        'ACTION-JOIN-CONTRIBUTORS-EMPTY',
        'Join explanation must reference at least one contributing record.',
      );
    }

    this.contributingRecords = [...init.contributingRecords];
    this.ruleId = init.ruleId.trim();
    this.ruleExpression = init.ruleExpression.trim();
    this.decision = init.decision;
    this.uncertaintyReason = init.uncertaintyReason?.trim();
    this.sharedConcept = init.sharedConcept?.trim();
    this.sharedHash = init.sharedHash?.trim();
  }

  toJSON(): Record<string, unknown> {
    return {
      contributingRecords: this.contributingRecords.map((r) => r.toJSON()),
      ruleId: this.ruleId,
      ruleExpression: this.ruleExpression,
      decision: this.decision,
      ...(this.uncertaintyReason ? { uncertaintyReason: this.uncertaintyReason } : {}),
      ...(this.sharedConcept ? { sharedConcept: this.sharedConcept } : {}),
      ...(this.sharedHash ? { sharedHash: this.sharedHash } : {}),
    };
  }
}

export interface RowActionWhenClause {
  field: string;
  equals: string | number | boolean | { readonly $number: string };
}

export type RowActionWhenDiscriminator =
  | RowActionWhenClause
  | { readonly all: readonly RowActionWhenClause[] };

export function whenClauses(
  when: RowActionWhenDiscriminator | undefined,
): readonly RowActionWhenClause[] {
  if (!when) return [];
  if ('all' in when && Array.isArray(when.all)) return when.all;
  if ('field' in when) return [when];
  return [];
}

export function formatWhenDiscriminator(when: RowActionWhenDiscriminator | undefined): string {
  return whenClauses(when)
    .map((c) => `${c.field} = ${JSON.stringify(c.equals)}`)
    .join(' AND ');
}

export function matchesWhenDiscriminator(
  rowValues: Record<string, unknown>,
  when: RowActionWhenDiscriminator | undefined,
): boolean {
  const clauses = whenClauses(when);
  if (clauses.length === 0) return true;
  for (const clause of clauses) {
    const actual = exactObjectField(rowValues, clause.field);
    if (actual === undefined || actual === null) return false;
    if (isExactNumber(actual)) {
      if (isExactNumber(clause.equals)) {
        if (compareExactNumbers(actual.$number, clause.equals.$number) !== 0) return false;
      } else if (typeof clause.equals === 'number') {
        if (actual.$number !== String(clause.equals) && Number(actual.$number) !== clause.equals)
          return false;
      } else if (actual.$number !== String(clause.equals)) {
        return false;
      }
    } else if (isExactNumber(clause.equals)) {
      if (!(typeof actual === 'number' && Number(clause.equals.$number) === actual)) return false;
    } else if (actual !== clause.equals && !sameMoment(actual, clause.equals)) {
      return false;
    }
  }
  return true;
}

export interface RowActionDefinitionInit {
  id: string;
  label: string;
  kind: ActionKind;
  context: RowActionContext | RowActionContextInit;
  parameters?: readonly (ParameterDeclaration | ParameterDeclarationInit)[];
  compositeScopes?: readonly (CompositeScopeRequirement | CompositeScopeRequirementInit)[];
  when?: RowActionWhenDiscriminator;
  recipeId?: string;
  relationshipId?: string;
  sourceUri?: string;
  sourceVersion?: string;
  contentDigest?: string;
  locator?: SourceLocator | SourceLocatorInit;
  joinExplanation?: JoinExplanation;
}

export class RowActionDefinition {
  readonly id: string;
  readonly label: string;
  readonly kind: ActionKind;
  readonly context: RowActionContext;
  readonly parameters: readonly ParameterDeclaration[];
  readonly compositeScopes: readonly CompositeScopeRequirement[];
  readonly when?: RowActionWhenDiscriminator;
  readonly recipeId?: string;
  readonly relationshipId?: string;
  readonly sourceUri?: string;
  readonly sourceVersion?: string;
  readonly contentDigest?: string;
  readonly locator?: SourceLocator;
  readonly joinExplanation?: JoinExplanation;

  constructor(init: RowActionDefinitionInit) {
    if (!init.id?.trim()) {
      throw new RowActionError('ACTION-ID-EMPTY', 'Action id must be non-empty.');
    }
    if (!init.label?.trim()) {
      throw new RowActionError('ACTION-LABEL-EMPTY', 'Action label must be non-empty.');
    }
    if (!SUPPORTED_ACTION_KINDS.includes(init.kind)) {
      throw new RowActionError(
        'ACTION-KIND-INVALID',
        `kind '${init.kind}' not supported. Must be one of ${[...SUPPORTED_ACTION_KINDS].sort().join(', ')}`,
      );
    }
    if (init.kind === 'related_rows' && !init.recipeId) {
      throw new RowActionError('ACTION-RECIPE-REQUIRED', 'related_rows action requires a recipeId.');
    }
    if (init.kind === 'open_source_witness') {
      if (!init.sourceUri) {
        throw new RowActionError('ACTION-WITNESS-URI-REQUIRED', 'open_source_witness requires sourceUri.');
      }
      if (!init.contentDigest) {
        throw new RowActionError('ACTION-WITNESS-DIGEST-REQUIRED', 'open_source_witness requires contentDigest.');
      }
      const cleaned = init.contentDigest.toLowerCase().replace(/^sha256:/, '');
      if (!SHA256_HEX_PATTERN.test(cleaned)) {
        throw new RowActionError(
          'ACTION-WITNESS-DIGEST-INVALID',
          `contentDigest must be a valid 64-character SHA-256 hex string, got ${init.contentDigest}`,
        );
      }
    }
    if (init.when !== undefined) {
      const clauses = whenClauses(init.when);
      const validClause = (c: unknown): c is RowActionWhenClause =>
        Boolean(c) &&
        typeof c === 'object' &&
        typeof (c as RowActionWhenClause).field === 'string' &&
        Boolean((c as RowActionWhenClause).field.trim()) &&
        ['string', 'number', 'boolean'].includes(typeof (c as RowActionWhenClause).equals);
      if (
        !init.when ||
        typeof init.when !== 'object' ||
        clauses.length === 0 ||
        !clauses.every(validClause)
      ) {
        throw new RowActionError(
          'ACTION-WHEN-INVALID',
          'when discriminator requires valid field name and scalar equals value(s).',
        );
      }
    }

    this.id = init.id.trim();
    this.label = init.label.trim();
    this.kind = init.kind;
    this.context =
      init.context instanceof RowActionContext
        ? init.context
        : new RowActionContext(init.context);
    this.parameters = init.parameters
      ? init.parameters.map((p) => (p instanceof ParameterDeclaration ? p : new ParameterDeclaration(p)))
      : [];
    this.compositeScopes = init.compositeScopes
      ? init.compositeScopes.map((c) =>
          c instanceof CompositeScopeRequirement ? c : new CompositeScopeRequirement(c),
        )
      : [];
    this.when = init.when
      ? 'all' in init.when
        ? { all: init.when.all.map((c) => ({ field: c.field.trim(), equals: c.equals })) }
        : { field: init.when.field.trim(), equals: init.when.equals }
      : undefined;
    this.recipeId = init.recipeId;
    this.relationshipId = init.relationshipId;
    this.sourceUri = init.sourceUri;
    this.sourceVersion = init.sourceVersion;
    this.contentDigest = init.contentDigest;
    this.locator = init.locator
      ? init.locator instanceof SourceLocator
        ? init.locator
        : new SourceLocator(init.locator)
      : undefined;
    this.joinExplanation = init.joinExplanation;
  }

  toJSON(): Record<string, unknown> {
    return {
      id: this.id,
      label: this.label,
      kind: this.kind,
      context: this.context.toJSON(),
      parameters: this.parameters.map((p) => p.toJSON()),
      compositeScopes: this.compositeScopes.map((c) => c.toJSON()),
      ...(this.when ? { when: { ...this.when } } : {}),
      ...(this.relationshipId ? { relationshipId: this.relationshipId } : {}),
      ...(this.recipeId ? { recipeId: this.recipeId } : {}),
      ...(this.sourceUri ? { sourceUri: this.sourceUri } : {}),
      ...(this.sourceVersion ? { sourceVersion: this.sourceVersion } : {}),
      ...(this.contentDigest ? { contentDigest: this.contentDigest } : {}),
      ...(this.locator ? { locator: this.locator.toJSON() } : {}),
      ...(this.joinExplanation ? { joinExplanation: this.joinExplanation.toJSON() } : {}),
    };
  }
}

export type IndexPage = {
  token: string;
  total: number;
  offset: number;
  positions: { member: number; row: number }[];
};

export interface RowActionOutcomeInit {
  indexPage?: IndexPage;
  status: OutcomeStatus;
  records?: ExactObject[];
  cursor?: string | number;
  /** This page continues an earlier one, so a single record here is not the only match. */
  continued?: boolean;
  refusalCode?: string;
  refusalReason?: string;
  sourceWitness?: Record<string, unknown>;
  joinExplanation?: JoinExplanation;
}

export class RowActionOutcome {
  readonly indexPage?: IndexPage;
  readonly continued?: boolean;
  readonly status: OutcomeStatus;
  readonly records: readonly ExactObject[];
  readonly cursor?: string | number;
  readonly refusalCode?: string;
  readonly refusalReason?: string;
  readonly sourceWitness?: Record<string, unknown>;
  readonly joinExplanation?: JoinExplanation;

  constructor(init: RowActionOutcomeInit) {
    if (!OUTCOME_STATUSES.includes(init.status)) {
      throw new RowActionError(
        'ACTION-OUTCOME-STATUS-INVALID',
        `Outcome status '${init.status}' not in ${[...OUTCOME_STATUSES].sort().join(', ')}`,
      );
    }

    const records = init.records ?? [];
    if (init.status === 'singular' && records.length !== 1) {
      throw new RowActionError(
        'ACTION-OUTCOME-SINGULAR-COUNT',
        `status='singular' requires exactly 1 record, got ${records.length}.`,
      );
    }
    // One page of a multi-record lookup may hold a single match: the last one, or a large one.
    const singleOnPage = records.length === 1 &&
      ((init.indexPage && init.indexPage.total > 1) || init.cursor !== undefined || init.continued);
    if (init.status === 'multiple' && records.length <= 1 && !singleOnPage) {
      throw new RowActionError(
        'ACTION-OUTCOME-MULTIPLE-COUNT',
        `status='multiple' requires >1 matching records, got ${records.length}.`,
      );
    }
    if (init.status === 'missing' && records.length !== 0) {
      throw new RowActionError(
        'ACTION-OUTCOME-MISSING-COUNT',
        `status='missing' requires 0 records, got ${records.length}.`,
      );
    }
    if (init.status === 'refused') {
      if (!init.refusalCode || !init.refusalReason) {
        throw new RowActionError(
          'ACTION-OUTCOME-REFUSED-DETAILS',
          "status='refused' requires both refusalCode and refusalReason.",
        );
      }
    }
    if (init.status === 'withheld' && !init.refusalReason) {
      throw new RowActionError(
        'ACTION-OUTCOME-WITHHELD-REASON',
        "status='withheld' requires a refusalReason explaining the withholding.",
      );
    }

    this.status = init.status;
    this.records = [...records];
    this.indexPage = init.indexPage;
    this.cursor = init.cursor;
    this.continued = init.continued;
    this.refusalCode = init.refusalCode;
    this.refusalReason = init.refusalReason;
    this.sourceWitness = init.sourceWitness ? { ...init.sourceWitness } : undefined;
    this.joinExplanation = init.joinExplanation;
  }

  toJSON(): Record<string, unknown> {
    return {
      status: this.status,
      records: this.records,
      ...(this.indexPage && { indexPage: this.indexPage }),
      ...(this.cursor !== undefined ? { cursor: this.cursor } : {}),
      ...(this.continued ? { continued: true } : {}),
      ...(this.refusalCode ? { refusalCode: this.refusalCode } : {}),
      ...(this.refusalReason ? { refusalReason: this.refusalReason } : {}),
      ...(this.sourceWitness ? { sourceWitness: this.sourceWitness } : {}),
      ...(this.joinExplanation ? { joinExplanation: this.joinExplanation.toJSON() } : {}),
    };
  }
}

export function bindRowActionParameters(
  action: RowActionDefinition,
  rowValues: Record<string, unknown>,
  invocationContext?: RowActionContext,
): Record<string, unknown> {
  // 1. Context check: refuse stale or mismatched version context
  if (invocationContext && !action.context.matches(invocationContext)) {
    throw new StaleContextRefusalError(
      'ACTION-STALE-CONTEXT',
      `Action ${action.id} bound to version (${action.context.datasetId}, ${action.context.versionId}) ` +
        `cannot be executed in context (${invocationContext.datasetId}, ${invocationContext.versionId}). ` +
        'Refusing stale/mismatched release context.',
    );
  }

  // 1b. Polymorphic when discriminator check
  if (action.when && !matchesWhenDiscriminator(rowValues, action.when)) {
    throw new MissingCompositeScopeError(
      'ACTION-WHEN-MISMATCH',
      `Action ${action.id} applies only when ${formatWhenDiscriminator(action.when)}.`,
    );
  }

  // 2. Composite scope requirements: never broaden query if key is missing!
  for (const comp of action.compositeScopes) {
    const missing = comp.requiredKeys.filter((k) => {
      const v = exactObjectField(rowValues, k);
      return v === undefined || v === null || (typeof v === 'string' && !v.trim());
    });
    if (missing.length > 0) {
      throw new MissingCompositeScopeError(
        'ACTION-COMPOSITE-SCOPE-MISSING',
        `Action ${action.id} requires complete composite scope '${comp.name}' ([${comp.requiredKeys.join(', ')}]), ` +
          `but missing key(s): [${missing.join(', ')}]. A missing key must not broaden a query.`,
      );
    }
  }

  // 3. Typed parameter binding
  const boundParams: Record<string, unknown> = {};
  for (const param of action.parameters) {
    const raw = exactObjectField(rowValues, param.name);
    if (raw === undefined || raw === null) {
      if (param.required) {
        throw new MissingCompositeScopeError(
          'ACTION-REQUIRED-PARAM-MISSING',
          `Action ${action.id} missing required parameter: '${param.name}'`,
        );
      }
      continue;
    }
    boundParams[param.name] = coerceAndValidateParameter(param.name, param.type, raw);
  }

  return boundParams;
}

function coerceAndValidateParameter(name: string, expectedType: ParameterType, value: unknown): unknown {
  if (expectedType === 'binary') {
    if (decodeExactBinary(value)) return value;
    if (typeof value === 'string') {
      const hex = decodeHexBytes(value);
      if (hex) {
        return { type: 'binary', encoding: 'base64', value: encodeBase64Bytes(hex) };
      }
    }
    throw new ExactTypeMismatchError(
      'ACTION-PARAM-TYPE-MISMATCH', `Parameter ${name} expected an exact binary value or hex key.`,
    );
  }
  if (expectedType === 'string') {
    if (typeof value !== 'string') {
      throw new ExactTypeMismatchError(
        'ACTION-PARAM-TYPE-MISMATCH',
        `Parameter ${name} expected string, got ${typeof value}: ${String(value)}`,
      );
    }
    return value;
  }

  if (expectedType === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new ExactTypeMismatchError(
        'ACTION-PARAM-TYPE-MISMATCH',
        `Parameter ${name} expected boolean, got ${typeof value}: ${String(value)}`,
      );
    }
    return value;
  }

  if (expectedType === 'date') {
    if (exactDateDays(value) !== undefined) return value;
    if (typeof value !== 'string' || !DATE_PATTERN.test(value.trim())) {
      throw new ExactTypeMismatchError(
        'ACTION-PARAM-TYPE-MISMATCH',
        `Parameter ${name} expected ISO 8601 date (YYYY-MM-DD), got ${String(value)}`,
      );
    }
    return value.trim();
  }

  // The reader that compares the value knows the column's unit and refuses text it cannot read.
  if (expectedType === 'timestamp') {
    if (typeof value === 'string' || isExactNumber(value) || timestampTick(value, 'ns')) return value;
    throw new ExactTypeMismatchError('ACTION-PARAM-TYPE-MISMATCH', `Parameter ${name} expected a timestamp, got ${JSON.stringify(value)}`);
  }

  if (expectedType === 'integer') {
    if (typeof value === 'boolean') {
      throw new ExactTypeMismatchError('ACTION-PARAM-TYPE-MISMATCH', `Parameter ${name} cannot be a boolean.`);
    }
    const parsed = parseExactNumber(value);
    if (typeof parsed === 'number') {
      if (!Number.isInteger(parsed)) {
        throw new ExactTypeMismatchError('ACTION-PARAM-TYPE-MISMATCH', `Parameter ${name} is not an integer: ${String(value)}`);
      }
      return parsed;
    }
    if (typeof parsed === 'bigint') {
      if (parsed > BigInt(MAX_SAFE_INTEGER) || parsed < BigInt(MIN_SAFE_INTEGER)) {
        return formatExactNumber(parsed);
      }
      return Number(parsed);
    }
    if (typeof parsed === 'string') {
      return formatExactNumber(parsed);
    }
    return parsed;
  }

  if (expectedType === 'number') {
    if (typeof value === 'boolean') {
      throw new ExactTypeMismatchError('ACTION-PARAM-TYPE-MISMATCH', `Parameter ${name} cannot be a boolean.`);
    }
    const parsed = parseExactNumber(value);
    if (typeof parsed === 'bigint' && (parsed > BigInt(MAX_SAFE_INTEGER) || parsed < BigInt(MIN_SAFE_INTEGER))) {
      return formatExactNumber(parsed);
    }
    return parsed;
  }

  throw new ExactTypeMismatchError('ACTION-PARAM-TYPE-UNSUPPORTED', `Unsupported type: ${expectedType}`);
}

export function buildHouseRollCallWitnessAction(params: {
  context: RowActionContext;
  congress: number;
  session: number;
  rollNumber: number;
  memberKey: string;
  sourceUri: string;
  contentDigest: string;
  votePosition: string;
  sourceVersion?: string;
}): { action: RowActionDefinition; locator: SourceLocator } {
  const { congress, session, rollNumber, memberKey, sourceUri, contentDigest, votePosition } = params;
  const sourceVersion = params.sourceVersion ?? '2026-03-25';
  const voteId = `${congress}-house-${session}-${rollNumber}`;

  const locator = new SourceLocator({
    kind: 'clerk_pointer',
    rendition: 'xml',
    details: {
      vote_id: voteId,
      member_id: memberKey,
      action: votePosition,
      clerk_url: `https://clerk.house.gov/evs/${2024 + (congress - 118) * 2}/roll${String(rollNumber).padStart(3, '0')}.xml`,
    },
  });

  const action = new RowActionDefinition({
    id: `witness-roll-${voteId}-${memberKey}`,
    label: `Inspect Clerk Original for Vote ${voteId} (${memberKey})`,
    kind: 'open_source_witness',
    context: params.context,
    parameters: [
      new ParameterDeclaration({ name: 'congress', type: 'integer' }),
      new ParameterDeclaration({ name: 'session', type: 'integer' }),
      new ParameterDeclaration({ name: 'roll_number', type: 'integer' }),
      new ParameterDeclaration({ name: 'member_key', type: 'string' }),
    ],
    compositeScopes: [
      new CompositeScopeRequirement({
        name: 'roll_call_scope',
        requiredKeys: ['congress', 'session', 'roll_number'],
      }),
    ],
    sourceUri,
    sourceVersion,
    contentDigest,
    locator,
  });

  return { action, locator };
}

export function buildJoinExplanation(params: {
  contributingRecords: readonly ContributingRecord[];
  ruleId: string;
  ruleExpression: string;
  decision?: JoinDecision;
  uncertaintyReason?: string;
  sharedConcept?: string;
  sharedHash?: string;
}): JoinExplanation {
  return new JoinExplanation({
    contributingRecords: params.contributingRecords,
    ruleId: params.ruleId,
    ruleExpression: params.ruleExpression,
    decision: params.decision ?? 'confirmed',
    uncertaintyReason: params.uncertaintyReason,
    sharedConcept: params.sharedConcept,
    sharedHash: params.sharedHash,
  });
}
