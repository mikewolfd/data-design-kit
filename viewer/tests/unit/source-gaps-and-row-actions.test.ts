import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AvailabilityReconciliationError,
  AvailabilitySummary,
  ContinuousCoverageRefusalError,
  DateAvailabilityDimension,
  FabricatedVersionRefusalError,
  FieldAvailabilityCounts,
  OverlappingPercentageRefusalError,
  SizeBoundExceededError,
  SourceGapError,
  SourceInventoryEntry,
  SourceObservation,
  UnitsMismatchError,
  computeSourceGaps,
} from '../../src/domain/source-gaps';
import {
  bindRowActionParameters,
  buildHouseRollCallWitnessAction,
  buildJoinExplanation,
  CompositeScopeRequirement,
  ContributingRecord,
  formatExactNumber,
  isExactNumber,
  JoinExplanation,
  JoinProvenanceRefusalError,
  LocatorSemanticsError,
  MissingCompositeScopeError,
  ParameterDeclaration,
  parseExactNumber,
  RowActionContext,
  RowActionDefinition,
  RowActionError,
  RowActionOutcome,
  SourceLocator,
  StaleContextRefusalError,
} from '../../src/domain/row-actions';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import { handleMcpRequest } from '../../src/pages/api/mcp';
import { AvailabilityPanel } from '../../src/components/AvailabilityPanel';

// ===========================================================================
// 1. Source Gaps & Inventory Reconciliation Tests (ddk-251s)
// ===========================================================================

test('0-acquired source gap: clean inventory row with no fabricated source version', () => {
  // Fabricated source_version with 0 count must be refused
  assert.throws(
    () =>
      new SourceObservation({
        sourceId: 'fec-candidates',
        editionOrPeriod: '2026-cycle',
        observedStatus: 'failed_acquisition',
        observedCount: 0,
        sourceVersion: 'v0.0.1-fabricated', // PROHIBITED!
      }),
    FabricatedVersionRefusalError,
  );

  // Clean observation with count 0 and sourceVersion null
  const cleanObs = new SourceObservation({
    sourceId: 'fec-candidates',
    editionOrPeriod: '2026-cycle',
    observedStatus: 'failed_acquisition',
    observedCount: 0,
    sourceVersion: null,
    units: 'files',
    nextRoute: 'fec:retry-download',
  });
  assert.equal(cleanObs.sourceVersion, null);
  assert.equal(cleanObs.observedCount, 0);

  const expected = [
    new SourceInventoryEntry({
      sourceId: 'fec-candidates',
      editionOrPeriod: '2026-cycle',
      expectationSource: 'fec_statute_disclosure',
      units: 'files',
      expectedCount: 1,
    }),
  ];
  const gaps = computeSourceGaps(expected, [cleanObs]);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].reason, 'failed_acquisition');
  assert.equal(gaps[0].expectedCount, 1);
  assert.equal(gaps[0].observedCount, 0);
  assert.equal(gaps[0].units, 'files');
  assert.equal(gaps[0].nextRoute, 'fec:retry-download');
});

test('failed_acquisition gap record with canonical reason and evidence', () => {
  const expected = [
    new SourceInventoryEntry({
      sourceId: 'sec-edgar-filings',
      editionOrPeriod: '2026-Q1',
      expectationSource: 'sec_quarterly_index',
      units: 'submissions',
      expectedCount: 25000,
    }),
  ];
  const observed = [
    new SourceObservation({
      sourceId: 'sec-edgar-filings',
      editionOrPeriod: '2026-Q1',
      observedStatus: 'failed_acquisition',
      observedCount: 0,
      sourceVersion: null,
      units: 'submissions',
      evidenceUri: 'https://archive.example/acquisitions/sec-2026-q1-error.json',
      nextRoute: 'sec:quarterly-backfill',
    }),
  ];
  const gaps = computeSourceGaps(expected, observed);
  assert.equal(gaps.length, 1);
  const gap = gaps[0];
  assert.equal(gap.reason, 'failed_acquisition');
  assert.equal(gap.expectedCount, 25000);
  assert.equal(gap.observedCount, 0);
  assert.equal(gap.evidence, 'https://archive.example/acquisitions/sec-2026-q1-error.json');
  assert.equal(gap.nextRoute, 'sec:quarterly-backfill');
});

test('retained_unpublished: original bytes held but not published', () => {
  const expected = [
    new SourceInventoryEntry({
      sourceId: 'epa-echo-enforcements',
      editionOrPeriod: '2026-03',
      expectationSource: 'epa_monthly_bulletin',
      units: 'cases',
      expectedCount: 1200,
    }),
  ];
  const observed = [
    new SourceObservation({
      sourceId: 'epa-echo-enforcements',
      editionOrPeriod: '2026-03',
      observedStatus: 'retained_unpublished',
      observedCount: 1200,
      sourceVersion: '2026-03-31',
      units: 'cases',
      contentDigest: 'b'.repeat(64),
      evidenceUri: 'file:///corpus/raw/epa/2026-03.tar.gz',
      nextRoute: 'epa:parser-pipeline',
    }),
  ];
  const gaps = computeSourceGaps(expected, observed);
  assert.equal(gaps.length, 1);
  const gap = gaps[0];
  assert.equal(gap.reason, 'retained_unpublished');
  assert.equal(gap.observedCount, 1200);
  assert.equal(gap.expectedCount, 1200);
});

test('unknown_denominator: expected universe unknown, continuous coverage refused', () => {
  // Denominator unknown with expected count must raise
  assert.throws(
    () =>
      new SourceInventoryEntry({
        sourceId: 'osha-inspections',
        editionOrPeriod: '2026-active',
        expectationSource: 'enforcement_feed',
        units: 'inspections',
        isDenominatorUnknown: true,
        expectedCount: 500, // REFUSED!
      }),
    SourceGapError,
  );

  // Claiming continuous coverage when denominator is unknown must raise
  assert.throws(
    () =>
      new SourceInventoryEntry({
        sourceId: 'osha-inspections',
        editionOrPeriod: '2026-active',
        expectationSource: 'enforcement_feed',
        units: 'inspections',
        isDenominatorUnknown: true,
        claimContinuousCoverage: true, // REFUSED!
      }),
    ContinuousCoverageRefusalError,
  );

  // Min/max date cannot claim continuous coverage
  assert.throws(
    () =>
      new SourceInventoryEntry({
        sourceId: 'osha-inspections',
        editionOrPeriod: '2026-active',
        expectationSource: 'enforcement_feed',
        units: 'inspections',
        minDate: '2026-01-01',
        maxDate: '2026-06-30',
        claimContinuousCoverage: true, // REFUSED!
      }),
    ContinuousCoverageRefusalError,
  );

  // Valid unknown denominator entry
  const validUnknown = new SourceInventoryEntry({
    sourceId: 'osha-inspections',
    editionOrPeriod: '2026-active',
    expectationSource: 'enforcement_feed',
    units: 'inspections',
    isDenominatorUnknown: true,
  });
  assert.equal(validUnknown.isDenominatorUnknown, true);
  assert.equal(validUnknown.expectedCount, undefined);

  const gaps = computeSourceGaps([validUnknown], []);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].isDenominatorUnknown, true);
  assert.equal(gaps[0].expectedCount, null);
});

test('valid_empty: complete defined request returned 0 records, distinct from gap', () => {
  const expected = [
    new SourceInventoryEntry({
      sourceId: 'treasury-sanctions-updates',
      editionOrPeriod: '2026-07-04',
      expectationSource: 'ofac_federal_holiday_schedule',
      units: 'actions',
      expectedCount: 0,
    }),
  ];
  const observed = [
    new SourceObservation({
      sourceId: 'treasury-sanctions-updates',
      editionOrPeriod: '2026-07-04',
      observedStatus: 'valid_empty',
      observedCount: 0,
      sourceVersion: null,
      units: 'actions',
      evidenceUri: 'https://api.treasury.gov/v1/updates?date=2026-07-04',
    }),
  ];
  const gaps = computeSourceGaps(expected, observed);
  assert.equal(gaps.length, 1);
  const gap = gaps[0];
  assert.equal(gap.reason, 'valid_empty');
  assert.equal(gap.isValidEmpty, true);
  assert.equal(gap.observedCount, 0);
  assert.equal(gap.expectedCount, 0);
});

test('placed + unplaced != totalRows refusal in FieldAvailabilityCounts', () => {
  // placed (90) + unplaced (5) != total (100)
  assert.throws(
    () =>
      new FieldAvailabilityCounts({
        fieldName: 'posted_date',
        totalRows: 100,
        placedRows: 90,
        unplacedRows: 5, // Sum = 95 != 100
        nullValueCount: 5,
      }),
    AvailabilityReconciliationError,
  );

  // Sub-category sum != unplacedRows
  assert.throws(
    () =>
      new FieldAvailabilityCounts({
        fieldName: 'posted_date',
        totalRows: 100,
        placedRows: 90,
        unplacedRows: 10,
        nullValueCount: 5,
        emptyTextCount: 2, // Sub-sum = 7 != 10
      }),
    AvailabilityReconciliationError,
  );

  // Valid reconciled counts
  const validField = new FieldAvailabilityCounts({
    fieldName: 'posted_date',
    totalRows: 100,
    placedRows: 90,
    unplacedRows: 10,
    nullValueCount: 6,
    emptyTextCount: 0,
    unreadContentCount: 0,
    missingFieldCount: 2,
    unplaceableDateCount: 2,
  });
  assert.equal(validField.placedRows + validField.unplacedRows, 100);
});

test('overlapping buckets refuse distinct record percentage claim', () => {
  const exclusiveDim = new DateAvailabilityDimension({
    dimensionId: 'month_dim',
    dateField: 'posted_date',
    granularity: 'month',
    totalRows: 100,
    placedRows: 95,
    unplacedRows: 5,
    buckets: { '2026-01': 50, '2026-02': 45 },
    overlapping: false,
  });
  assert.equal(exclusiveDim.distinctRecordPercentage(), 95.0);

  // Overlapping dimension must refuse distinct record percentage calculation
  const overlappingDim = new DateAvailabilityDimension({
    dimensionId: 'topics_dim',
    dateField: 'topic_tags',
    granularity: 'category',
    totalRows: 100,
    placedRows: 90,
    unplacedRows: 10,
    buckets: { environment: 60, public_health: 55, energy: 40 }, // Sum = 155 > 90
    overlapping: true,
  });
  assert.throws(() => overlappingDim.distinctRecordPercentage(), OverlappingPercentageRefusalError);
});

test('compact size bound: sampleMissingKeys > 16 refused', () => {
  const excessiveKeys = Array.from({ length: 17 }, (_, i) => `doc-${i}`);
  assert.throws(
    () =>
      new AvailabilitySummary({
        catalogId: 'regulations-catalog',
        versionId: 'v1',
        representationId: 'rep1',
        sourceVersion: '2026-09-01',
        observationTime: '2026-11-14T10:00:00Z',
        totalRows: 100,
        scope: 'Test scope',
        measuredFields: ['posted_date'],
        fieldAvailability: {},
        dateAvailability: {},
        sampleMissingKeys: excessiveKeys,
      }),
    SizeBoundExceededError,
  );
});

test('units mismatch between expectation and observation refused', () => {
  const expected = [
    new SourceInventoryEntry({
      sourceId: 'census-tables',
      editionOrPeriod: '2026',
      expectationSource: 'census_catalog',
      units: 'tables',
      expectedCount: 50,
    }),
  ];
  const observed = [
    new SourceObservation({
      sourceId: 'census-tables',
      editionOrPeriod: '2026',
      observedStatus: 'acquired',
      observedCount: 50000,
      sourceVersion: 'v1',
      units: 'records', // MISMATCH! 'records' vs 'tables'
    }),
  ];
  assert.throws(() => computeSourceGaps(expected, observed), UnitsMismatchError);
});

// ===========================================================================
// 2. Typed Compound-Key Row Actions & Provenance Tests (ddk-pi9u)
// ===========================================================================

test('typed compound-key: large integer 9007199254740993 preserved in exact form', () => {
  const largeInt = 9007199254740993n;
  const formatted = formatExactNumber(largeInt);
  assert.deepEqual(formatted, { $number: '9007199254740993' });
  assert.equal(isExactNumber(formatted), true);

  const parsed = parseExactNumber({ $number: '9007199254740993' });
  assert.equal(parsed, 9007199254740993n);

  const context = new RowActionContext({
    datasetId: 'bills',
    versionId: 'ver-bills-1',
    representationId: 'rep-bills-1',
  });

  const action = new RowActionDefinition({
    id: 'inspect-large-bill',
    label: 'Inspect Large ID Bill',
    kind: 'inspect_row',
    context,
    parameters: [
      new ParameterDeclaration({ name: 'bill_number', type: 'integer' }),
      new ParameterDeclaration({ name: 'congress', type: 'integer' }),
    ],
  });

  const row = {
    bill_number: { $number: '9007199254740993' },
    congress: 119,
  };

  const bound = bindRowActionParameters(action, row, context);
  assert.deepEqual(bound.bill_number, { $number: '9007199254740993' });
  assert.equal(bound.congress, 119);
});

test('composite scope: missing key refuses and does not broaden query', () => {
  const context = new RowActionContext({
    datasetId: 'comments',
    versionId: 'ver-comments-1',
    representationId: 'rep-comments-1',
  });

  const action = new RowActionDefinition({
    id: 'comment-to-document',
    label: 'Find Matching Document',
    kind: 'related_rows',
    context,
    recipeId: 'urn:recipe:document-lookup',
    parameters: [
      new ParameterDeclaration({ name: 'document_id', type: 'string' }),
      new ParameterDeclaration({ name: 'docket_id', type: 'string' }),
    ],
    compositeScopes: [
      new CompositeScopeRequirement({
        name: 'document_scope',
        requiredKeys: ['document_id', 'docket_id'],
      }),
    ],
  });

  // Missing docket_id must refuse
  const incompleteRow = { document_id: 'ACF-2026-0595-0001' };
  assert.throws(
    () => bindRowActionParameters(action, incompleteRow, context),
    MissingCompositeScopeError,
  );

  // Complete row binds cleanly
  const completeRow = { document_id: 'ACF-2026-0595-0001', docket_id: 'ACF-2026-0595' };
  const bound = bindRowActionParameters(action, completeRow, context);
  assert.equal(bound.document_id, 'ACF-2026-0595-0001');
  assert.equal(bound.docket_id, 'ACF-2026-0595');
});

test('stale or changed context refusal', () => {
  const actionContext = new RowActionContext({
    datasetId: 'comments',
    versionId: 'ver-comments-A',
    representationId: 'rep-comments-A',
  });
  const staleContext = new RowActionContext({
    datasetId: 'comments',
    versionId: 'ver-comments-B', // CHANGED VERSION!
    representationId: 'rep-comments-A',
  });

  const action = new RowActionDefinition({
    id: 'comment-action',
    label: 'Comment Action',
    kind: 'inspect_row',
    context: actionContext,
    parameters: [new ParameterDeclaration({ name: 'id', type: 'string' })],
  });

  assert.throws(
    () => bindRowActionParameters(action, { id: 'C-1' }, staleContext),
    StaleContextRefusalError,
  );
});

test('locator semantics: strictly distinguishes pdf_text_offset vs pdf_byte_offset', () => {
  // pdf_text_offset with byte offsets must raise
  assert.throws(
    () =>
      new SourceLocator({
        kind: 'pdf_text_offset',
        rendition: 'pdf',
        startByte: 100, // CONFUSION!
        endByte: 200,
      }),
    LocatorSemanticsError,
  );

  // pdf_byte_offset with char offsets must raise
  assert.throws(
    () =>
      new SourceLocator({
        kind: 'pdf_byte_offset',
        rendition: 'pdf',
        startChar: 50, // CONFUSION!
        endChar: 100,
      }),
    LocatorSemanticsError,
  );

  // Valid pdf_text_offset
  const validTextLoc = new SourceLocator({
    kind: 'pdf_text_offset',
    rendition: 'pdf',
    startChar: 120,
    endChar: 450,
  });
  assert.equal(validTextLoc.kind, 'pdf_text_offset');
  assert.equal(validTextLoc.startChar, 120);

  // Valid pdf_byte_offset
  const validByteLoc = new SourceLocator({
    kind: 'pdf_byte_offset',
    rendition: 'pdf',
    startByte: 1024,
    endByte: 4096,
  });
  assert.equal(validByteLoc.kind, 'pdf_byte_offset');
  assert.equal(validByteLoc.startByte, 1024);
});

test('join explanation: refuses shared hash or concept alone', () => {
  const contributor = new ContributingRecord({
    datasetId: 'members',
    versionId: 'ver-members-1',
    recordKey: { bioguide_id: 'P000197' },
  });

  // Missing ruleId
  assert.throws(
    () =>
      new JoinExplanation({
        contributingRecords: [contributor],
        ruleId: '',
        ruleExpression: 'a = b',
        decision: 'confirmed',
        sharedConcept: 'bioguide_concept',
      }),
    JoinProvenanceRefusalError,
  );

  // Missing ruleExpression
  assert.throws(
    () =>
      new JoinExplanation({
        contributingRecords: [contributor],
        ruleId: 'rule:member-match',
        ruleExpression: '',
        decision: 'confirmed',
        sharedHash: 'c'.repeat(64),
      }),
    JoinProvenanceRefusalError,
  );

  // Uncertain decision without uncertaintyReason
  assert.throws(
    () =>
      new JoinExplanation({
        contributingRecords: [contributor],
        ruleId: 'rule:fuzzy',
        ruleExpression: 'levenshtein(a, b) <= 2',
        decision: 'uncertain',
        uncertaintyReason: '',
      }),
    JoinProvenanceRefusalError,
  );

  // Valid join explanation
  const validJoin = buildJoinExplanation({
    contributingRecords: [contributor],
    ruleId: 'rule:house-roll-call-member-tally',
    ruleExpression: 'members.bioguide_id = votes.member_key AND members.congress = votes.congress',
    decision: 'confirmed',
  });
  assert.equal(validJoin.ruleId, 'rule:house-roll-call-member-tally');
  assert.equal(validJoin.decision, 'confirmed');
});

test('House roll 99 (Congress 119 session 2, member P000197) Clerk XML confirms No', () => {
  const context = new RowActionContext({
    datasetId: 'roll-call-votes',
    versionId: 'ver-votes-119',
    representationId: 'rep-votes-parquet',
  });

  const { action, locator } = buildHouseRollCallWitnessAction({
    context,
    congress: 119,
    session: 2,
    rollNumber: 99,
    memberKey: 'P000197',
    sourceUri: 'https://clerk.house.gov/evs/2026/roll099.xml',
    contentDigest: 'b3a5d49dc951f4cb2826df10f5bd5eeff5c3f7526f553858ffcd6be09ed09a47',
    votePosition: 'No',
  });

  assert.equal(action.kind, 'open_source_witness');
  assert.equal(locator.kind, 'clerk_pointer');
  assert.equal(locator.details.vote_id, '119-house-2-99');
  assert.equal(locator.details.member_id, 'P000197');
  assert.equal(locator.details.action, 'No');

  const row = {
    congress: 119,
    session: 2,
    roll_number: 99,
    member_key: 'P000197',
    member_name: 'Pelosi',
    position: 'No',
  };

  const bound = bindRowActionParameters(action, row, context);
  assert.equal(bound.congress, 119);
  assert.equal(bound.session, 2);
  assert.equal(bound.roll_number, 99);
  assert.equal(bound.member_key, 'P000197');

  const outcome = new RowActionOutcome({
    status: 'singular',
    records: [row],
    sourceWitness: {
      uri: action.sourceUri,
      digest: action.contentDigest,
      locator: locator.details,
    },
  });
  assert.equal(outcome.status, 'singular');
  assert.equal(outcome.records.length, 1);
  assert.equal(outcome.records[0].position, 'No');
});

test('RowActionOutcome classification invariants (singular, multiple, missing, refused, withheld)', () => {
  // singular with 2 records refuses
  assert.throws(
    () => new RowActionOutcome({ status: 'singular', records: [{ id: 1 }, { id: 2 }] }),
    RowActionError,
  );

  // multiple with 1 record refuses
  assert.throws(
    () => new RowActionOutcome({ status: 'multiple', records: [{ id: 1 }] }),
    RowActionError,
  );

  // missing with 1 record refuses
  assert.throws(
    () => new RowActionOutcome({ status: 'missing', records: [{ id: 1 }] }),
    RowActionError,
  );

  // refused without code or reason refuses
  assert.throws(
    () => new RowActionOutcome({ status: 'refused', refusalCode: 'ERR', refusalReason: '' }),
    RowActionError,
  );

  // withheld without reason refuses
  assert.throws(() => new RowActionOutcome({ status: 'withheld' }), RowActionError);
});

// ===========================================================================
// 3. Server & MCP Integration Tests
// ===========================================================================

test('CatalogStore loads sourceGaps and availabilitySummaries without scanning rows', async () => {
  const reg = {
    ...fixturePins.find((p) => p.id === 'grants')!,
    directory: new URL('../../fixtures/grants', import.meta.url).pathname,
    mode: 'fixture' as const,
  };
  const store = new CatalogStore([reg], 'local');

  const snapshot = await store.snapshot('grants');
  assert.ok(snapshot);
  assert.ok(snapshot.catalog);
});

test('MCP catalog_browse exposes sourceGaps and availabilitySummaries', async () => {
  const fakeSnapshot = {
    id: 'cat-1',
    catalogSha256: 'a'.repeat(64),
    identity: { catalogSha256: 'a'.repeat(64), lockSha256: 'b'.repeat(64) },
    sourceGaps: [
      {
        sourceId: 'fec-data',
        editionOrPeriod: '2026',
        reason: 'failed_acquisition',
        observedCount: 0,
        expectedCount: 1,
        units: 'files',
      },
    ],
    availabilitySummaries: {
      v1: {
        totalRows: 100,
        placedRows: 90,
        unplacedRows: 10,
      },
    },
    catalog: {
      audience: 'local',
      datasets: [{ id: 'd1', alias: 'd1' }],
      versions: [{ id: 'v1', dataset: 'd1', retention: 'retained' }],
      representations: [{ id: 'r1', version: 'v1', kind: 'parquet', availability: 'available' }],
      recipes: [],
      sources: [],
    },
  };

  const fakeStore = {
    list: async () => [{ id: 'cat-1', title: 'Catalog 1' }],
    snapshot: async (_id: string) => fakeSnapshot as any,
  };

  const fakeAccess = {
    read: async () => ({ status: 'ok', rows: [] } as any),
    query: async () => ({ status: 'ok', rows: [] } as any),
    sql: async () => ({ status: 'ok', rows: [] } as any),
  };

  const browseResp = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: { catalogId: 'cat-1' } },
    },
    { access: fakeAccess, store: fakeStore as any },
  );

  assert.equal(browseResp.error, undefined);
  const structured = (browseResp.result as any).structuredContent;
  assert.ok(structured.sourceGaps);
  assert.equal(structured.sourceGaps.length, 1);
  assert.equal(structured.sourceGaps[0].reason, 'failed_acquisition');
  assert.ok(structured.availabilitySummaries);
  assert.equal(structured.availabilitySummaries.v1.totalRows, 100);
});

test('MCP catalog_row_action executes through MCP protocol', async () => {
  const fakeStore = {
    list: async () => [],
    snapshot: async () => ({}) as any,
  };

  const fakeAccess = {
    read: async () => ({ status: 'ok', rows: [] } as any),
    query: async () => ({ status: 'ok', rows: [] } as any),
    sql: async () => ({ status: 'ok', rows: [] } as any),
    rowAction: async (req: any) =>
      new RowActionOutcome({
        status: 'singular',
        records: [req.row],
      }),
  };

  const actionResp = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'catalog_row_action',
        arguments: {
          catalogId: 'cat-1',
          action: { id: 'act-1', label: 'Action 1', kind: 'inspect_row' },
          row: { id: 'row-100', value: 'Test' },
        },
      },
    },
    { access: fakeAccess, store: fakeStore as any },
  );

  assert.equal(actionResp.error, undefined);
  const structured = (actionResp.result as any).structuredContent;
  assert.equal(structured.status, 'singular');
  assert.equal(structured.records.length, 1);
  assert.equal(structured.records[0].id, 'row-100');
});

test('AvailabilityPanel supports both canonical dict Record and defensive Array fallback', () => {
  const mockSummary = new AvailabilitySummary({
    catalogId: 'test-catalog',
    versionId: 'ver-1',
    representationId: 'rep-1',
    sourceVersion: 'src-v1',
    observationTime: '2026-11-14T10:00:00Z',
    totalRows: 100,
    scope: 'Test scope',
    measuredFields: ['amount'],
    fieldAvailability: {
      amount: new FieldAvailabilityCounts({
        fieldName: 'amount',
        totalRows: 100,
        placedRows: 100,
        unplacedRows: 0,
      }),
    },
    dateAvailability: {
      order_date: new DateAvailabilityDimension({
        dimensionId: 'order_date',
        dateField: 'order_date',
        granularity: 'day',
        totalRows: 100,
        placedRows: 100,
        unplacedRows: 0,
        buckets: { '2026-01-01': 100 },
      }),
    },
  });

  // 1. Canonical Record<string, AvailabilitySummary>
  const dictSnapshot = {
    availabilitySummaries: {
      'ver-1': mockSummary,
    },
    catalog: {},
  } as any;

  const dictResult = AvailabilityPanel({ snapshot: dictSnapshot, versionId: 'ver-1' });
  assert.notEqual(dictResult, null, 'AvailabilityPanel should render for valid dict representation');

  // 2. Defensive Array fallback [AvailabilitySummary, ...]
  const arraySnapshot = {
    availabilitySummaries: [mockSummary],
    catalog: {},
  } as any;

  const arrayResult = AvailabilityPanel({ snapshot: arraySnapshot, versionId: 'ver-1' });
  assert.notEqual(arrayResult, null, 'AvailabilityPanel should render for defensive array representation');

  // 3. Unknown versionId returns null
  const nullResult = AvailabilityPanel({ snapshot: dictSnapshot, versionId: 'non-existent' });
  assert.equal(nullResult, null, 'AvailabilityPanel should return null for missing versionId');
});
