"""Independent positive and adversarial negative tests for source gaps and row actions.

Covers:
- 0-acquired source gap: clean inventory row with no fabricated source version
- failed_acquisition / failed_download gap record
- retained_unpublished: original bytes held but not published
- unknown_denominator: expected universe unknown, no continuous coverage claim
- valid_empty: defined complete request returned 0 records, distinct from gap
- placed + unplaced != total_rows refusal
- overlapping-% refusal: overlapping dimension cannot claim % of total distinct records
- huge inline array refusal: missing-key array > 16 items refused
- typed compound key preservation: large integer 9007199254740993 preserved in exact form
- congress+session missing key refusal: action refuses when composite scope is incomplete
- stale version refusal: action refuses when executed against wrong / changed version
- PDF text vs byte locator distinction: char offset vs byte offset cannot be confused
- join-rule provenance explanation: refusal of shared-hash/concept alone, validation of rule_id + rule_expression + decision
- House roll 99 (Congress 119, session 2, member P000197) to retained Clerk original confirming No
"""

from decimal import Decimal
import json
import pytest

from ddk.source_gaps import (
    CANONICAL_GAP_REASONS,
    MAX_INLINE_SAMPLE_KEYS,
    AvailabilityReconciliationError,
    AvailabilitySummary,
    ContinuousCoverageRefusalError,
    DateAvailabilityDimension,
    FabricatedVersionRefusalError,
    FieldAvailabilityCounts,
    OverlappingPercentageRefusalError,
    SizeBoundExceededError,
    SourceGapError,
    SourceGapRecord,
    SourceInventoryEntry,
    SourceObservation,
    UnitsMismatchError,
    compute_source_gaps,
    generate_date_availability_sql,
    generate_field_availability_sql,
)
from ddk.row_actions import (
    MAX_SAFE_INTEGER,
    CompositeScopeRequirement,
    ContributingRecord,
    ExactNumber,
    ExactTypeMismatchError,
    JoinExplanation,
    JoinProvenanceRefusalError,
    LocatorSemanticsError,
    MissingCompositeScopeError,
    ParameterDeclaration,
    RowActionContext,
    RowActionDefinition,
    RowActionError,
    RowActionOutcome,
    SourceLocator,
    StaleContextRefusalError,
    bind_row_action_parameters,
    build_comment_to_document_action,
    build_house_roll_call_witness_action,
    build_join_explanation,
    format_exact_number,
    is_exact_number,
    parse_exact_number,
)


# ===========================================================================
# 1. Source Gaps & Inventory Reconciliation Tests (ddk-251s)
# ===========================================================================


def test_zero_acquired_source_gap_clean_inventory_row_no_fabricated_version():
    """Sources with 0 acquired versions stay clean inventory rows with no fabricated version."""
    # Attempting to assign a fabricated source_version to 0-count observation must be refused
    with pytest.raises(FabricatedVersionRefusalError) as exc_info:
        SourceObservation(
            source_id="fec-bulk-candidates",
            edition_or_period="2026-cycle",
            observed_status="failed_acquisition",
            observed_count=0,
            source_version="v0.0.1-fabricated",  # PROHIBITED!
            observation_time="2026-11-14T10:00:00Z",
        )
    assert "must stay clean inventory rows without fabricated source version" in str(exc_info.value)

    # Valid clean observation with 0 count has source_version=None
    clean_obs = SourceObservation(
        source_id="fec-bulk-candidates",
        edition_or_period="2026-cycle",
        observed_status="failed_acquisition",
        observed_count=0,
        source_version=None,
        units="files",
        observation_time="2026-11-14T10:00:00Z",
        next_route="fec:retry-download",
    )
    assert clean_obs.source_version is None
    assert clean_obs.observed_count == 0

    expected = [
        SourceInventoryEntry(
            source_id="fec-bulk-candidates",
            edition_or_period="2026-cycle",
            expectation_source="fec_statute_disclosure",
            units="files",
            expected_count=1,
        )
    ]
    gaps = compute_source_gaps(expected, [clean_obs])
    assert len(gaps) == 1
    gap = gaps[0]
    assert gap.reason == "failed_acquisition"
    assert gap.expected_count == 1
    assert gap.observed_count == 0
    assert gap.units == "files"
    assert gap.next_route == "fec:retry-download"


def test_failed_download_gap_record():
    """A failed download produces a checked gap record with canonical reason 'failed_acquisition'."""
    expected = [
        SourceInventoryEntry(
            source_id="gpo-crpt-118",
            edition_or_period="118-2",
            expectation_source="gpo_govinfo_sitemap",
            units="packages",
            expected_count=50,
        )
    ]
    observed = [
        SourceObservation(
            source_id="gpo-crpt-118",
            edition_or_period="118-2",
            observed_status="failed_acquisition",
            observed_count=0,
            source_version=None,
            units="packages",
            observation_time="2026-11-14T08:00:00Z",
            evidence_uri="urn:gpo:error:http-503",
            next_route="gpo:reharvest",
        )
    ]
    gaps = compute_source_gaps(expected, observed)
    assert len(gaps) == 1
    assert gaps[0].reason == "failed_acquisition"
    assert gaps[0].evidence == "urn:gpo:error:http-503"
    assert gaps[0].observed_count == 0


def test_retained_unpublished_gap_record():
    """Retained original bytes that are not yet published produce 'retained_unpublished'."""
    expected = [
        SourceInventoryEntry(
            source_id="senate-clerk-nominations",
            edition_or_period="119-1",
            expectation_source="senate_executive_calendar",
            units="nominations",
            expected_count=120,
        )
    ]
    observed = [
        SourceObservation(
            source_id="senate-clerk-nominations",
            edition_or_period="119-1",
            observed_status="retained_unpublished",
            observed_count=120,
            source_version="sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
            units="nominations",
            observation_time="2026-11-14T09:00:00Z",
            content_digest="fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
            receipt_id="rcpt-senate-exec-20261114",
            next_route="pipeline:promote-to-release",
        )
    ]
    gaps = compute_source_gaps(expected, observed)
    assert len(gaps) == 1
    assert gaps[0].reason == "retained_unpublished"
    assert gaps[0].expected_count == 120
    assert gaps[0].observed_count == 120
    assert gaps[0].next_route == "pipeline:promote-to-release"


def test_incomplete_acquisition_gap_record():
    """Acquisition that returned fewer rows than expected records 'incomplete_acquisition'."""
    expected = [
        SourceInventoryEntry(
            source_id="regulations-docket-comments",
            edition_or_period="ACF-2026-0595",
            expectation_source="regulations_api_metadata",
            units="comments",
            expected_count=1000,
        )
    ]
    observed = [
        SourceObservation(
            source_id="regulations-docket-comments",
            edition_or_period="ACF-2026-0595",
            observed_status="acquired",
            observed_count=650,
            source_version="sha256:111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0000",
            units="comments",
            observation_time="2026-11-14T09:30:00Z",
            next_route="regulations:resume-cursor",
        )
    ]
    gaps = compute_source_gaps(expected, observed)
    assert len(gaps) == 1
    assert gaps[0].reason == "incomplete_acquisition"
    assert gaps[0].expected_count == 1000
    assert gaps[0].observed_count == 650


def test_all_canonical_reasons_preserved():
    """All 10 canonical gap reasons are distinguished without fabrication."""
    for reason in CANONICAL_GAP_REASONS:
        expected = [
            SourceInventoryEntry(
                source_id="test-source",
                edition_or_period=f"period-{reason}",
                expectation_source="test_manifest",
                units="items",
                expected_count=10,
            )
        ]
        count = 0 if reason in {"failed_acquisition", "not_selected", "publisher_omission"} else 10
        obs = SourceObservation(
            source_id="test-source",
            edition_or_period=f"period-{reason}",
            observed_status=reason,
            observed_count=count,
            source_version="v-test" if count > 0 else None,
            units="items",
            observation_time="2026-11-14T10:00:00Z",
        )
        gaps = compute_source_gaps(expected, [obs])
        assert len(gaps) == 1
        assert gaps[0].reason == reason


def test_unknown_denominator_refuses_continuous_coverage_claim():
    """When expected denominator is unknown, continuous coverage cannot be claimed."""
    # Attempting to claim continuous coverage with unknown denominator must raise
    with pytest.raises(ContinuousCoverageRefusalError) as exc_info:
        SourceInventoryEntry(
            source_id="courtlistener-opinions",
            edition_or_period="historical-all",
            expectation_source="courtlistener_archive",
            units="records",
            expected_count=None,
            is_denominator_unknown=True,
            claim_continuous_coverage=True,  # REFUSED!
        )
    assert "Continuous coverage cannot be claimed when expected denominator is unknown" in str(exc_info.value)

    # Valid entry with unknown denominator
    valid_unknown = SourceInventoryEntry(
        source_id="courtlistener-opinions",
        edition_or_period="historical-all",
        expectation_source="courtlistener_archive",
        units="records",
        expected_count=None,
        is_denominator_unknown=True,
        claim_continuous_coverage=False,
    )
    gaps = compute_source_gaps([valid_unknown], [])
    assert len(gaps) == 1
    assert gaps[0].reason == "unknown_denominator"
    assert gaps[0].expected_count is None
    assert gaps[0].is_denominator_unknown is True

    dated = compute_source_gaps([valid_unknown], [], observation_time="2026-11-14T10:00:00Z")
    assert dated[0].observation_time == "2026-11-14T10:00:00Z"


def test_min_max_dates_refuses_continuous_coverage_claim():
    """Earliest and latest dates cannot establish continuous or release-wide coverage."""
    with pytest.raises(ContinuousCoverageRefusalError) as exc_info:
        SourceInventoryEntry(
            source_id="statutes-at-large",
            edition_or_period="1789-2026",
            expectation_source="loc_catalog",
            units="volumes",
            min_date="1789-03-04",
            max_date="2026-11-14",
            claim_continuous_coverage=True,  # REFUSED!
        )
    assert "Earliest (1789-03-04) and latest (2026-11-14) dates cannot establish continuous" in str(exc_info.value)


def test_valid_empty_distinct_from_gap():
    """A complete defined request observed to return nothing produces valid_empty, distinct from gap."""
    expected = [
        SourceInventoryEntry(
            source_id="special-committee-hearings",
            edition_or_period="2026-08",  # August recess: 0 hearings held
            expectation_source="committee_schedule",
            units="hearings",
            expected_count=0,
        )
    ]
    observed = [
        SourceObservation(
            source_id="special-committee-hearings",
            edition_or_period="2026-08",
            observed_status="valid_empty",
            observed_count=0,
            source_version=None,
            units="hearings",
            observation_time="2026-11-14T10:00:00Z",
            next_route="schedule:recheck-adjournment",
        )
    ]
    gaps = compute_source_gaps(expected, observed)
    assert len(gaps) == 1
    assert gaps[0].reason == "valid_empty"
    assert gaps[0].is_valid_empty is True
    assert gaps[0].observed_count == 0


def test_units_mismatch_refusal():
    """Comparing counts across incompatible units raises UnitsMismatchError."""
    expected = [
        SourceInventoryEntry(
            source_id="crs-reports",
            edition_or_period="2026-11",
            expectation_source="crs_index",
            units="editions",
            expected_count=15,
        )
    ]
    observed = [
        SourceObservation(
            source_id="crs-reports",
            edition_or_period="2026-11",
            observed_status="acquired",
            observed_count=1500,
            source_version="sha256:99990000111122223333444455556666777788889999aaaabbbbccccddddeeee",
            units="pages",  # Incompatible with "editions"!
            observation_time="2026-11-14T10:00:00Z",
        )
    ]
    with pytest.raises(UnitsMismatchError) as exc_info:
        compute_source_gaps(expected, observed)
    assert "Cannot compare source crs-reports expected units 'editions' with observed units 'pages'" in str(exc_info.value)


# ===========================================================================
# 2. Date & Field Availability Summaries (ddk-251s)
# ===========================================================================


def test_field_availability_reconciliation_placed_plus_unplaced_equals_total():
    """Field availability requires placed + unplaced == total_rows and sub-category reconciliation."""
    # Positive case: 80 placed + 20 unplaced == 100 total
    field_counts = FieldAvailabilityCounts(
        field_name="policy_area",
        total_rows=100,
        placed_rows=80,
        unplaced_rows=20,
        null_value_count=10,
        empty_text_count=5,
        unread_content_count=3,
        missing_field_count=2,
    )
    assert field_counts.placed_rows + field_counts.unplaced_rows == 100

    # Negative case 1: placed + unplaced != total_rows
    with pytest.raises(AvailabilityReconciliationError) as exc_info:
        FieldAvailabilityCounts(
            field_name="policy_area",
            total_rows=100,
            placed_rows=80,
            unplaced_rows=25,  # 80 + 25 = 105 != 100!
            null_value_count=25,
        )
    assert "placed (80) + unplaced (25) != total (100)" in str(exc_info.value)

    # Negative case 2: unplaced breakdown mismatch
    with pytest.raises(AvailabilityReconciliationError) as exc_info:
        FieldAvailabilityCounts(
            field_name="policy_area",
            total_rows=100,
            placed_rows=80,
            unplaced_rows=20,
            null_value_count=10,
            empty_text_count=2,  # sum = 12 != 20!
        )
    assert "unplaced breakdown sum (12) != unplaced_rows (20)" in str(exc_info.value)


def test_date_availability_exclusive_bucket_reconciliation():
    """Exclusive date dimensions require sum(buckets) == placed_rows."""
    # Positive case
    dim = DateAvailabilityDimension(
        dimension_id="dim-months",
        date_field="action_date",
        granularity="month",
        total_rows=100,
        placed_rows=90,
        unplaced_rows=10,
        buckets={"2026-01": 30, "2026-02": 35, "2026-03": 25},
        overlapping=False,
        unplaceable_date_count=10,
    )
    assert sum(dim.buckets.values()) == dim.placed_rows
    assert dim.distinct_record_percentage() == 90.0

    # Negative case: bucket sum != placed_rows
    with pytest.raises(AvailabilityReconciliationError) as exc_info:
        DateAvailabilityDimension(
            dimension_id="dim-months",
            date_field="action_date",
            granularity="month",
            total_rows=100,
            placed_rows=90,
            unplaced_rows=10,
            buckets={"2026-01": 30, "2026-02": 35, "2026-03": 20},  # sum = 85 != 90!
            overlapping=False,
        )
    assert "sum of exclusive buckets (85) != placed rows (90)" in str(exc_info.value)


def test_overlapping_percentage_refusal():
    """Overlapping bucket counts must NEVER masquerade as % of distinct records."""
    # In an overlapping dimension, a bill can have multiple subject categories
    dim_overlapping = DateAvailabilityDimension(
        dimension_id="dim-subjects",
        date_field="category",
        granularity="category",
        total_rows=100,
        placed_rows=80,
        unplaced_rows=20,
        buckets={"Taxation": 50, "Energy": 45, "Health": 40},  # sum = 135 > placed_rows (80)
        overlapping=True,
    )
    assert sum(dim_overlapping.buckets.values()) == 135

    # Attempting to call distinct_record_percentage() must refuse with OverlappingPercentageRefusalError
    with pytest.raises(OverlappingPercentageRefusalError) as exc_info:
        dim_overlapping.distinct_record_percentage()
    assert "sum of overlapping buckets (135) cannot masquerade as a % of distinct records" in str(exc_info.value)


def test_huge_inline_array_refusal_size_bounds():
    """Refuse dumping large raw missing-key arrays inline (> 16 items) per WL-SUMMARY-READ."""
    # Positive case: <= 16 sample keys
    summary_ok = AvailabilitySummary(
        catalog_id="spicygov-test",
        version_id="v1",
        representation_id="rep1",
        source_version="sha256:abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
        measured_fields=("policy_area", "subject"),
        scope={"congress": 119},
        observation_time="2026-11-14T10:00:00Z",
        total_rows=100,
        sample_missing_keys=("119-hr-1", "119-hr-2", "119-hr-3"),
    )
    assert len(summary_ok.sample_missing_keys) == 3

    # Negative case: 17 keys (> 16) must be refused
    huge_sample = tuple(f"119-hr-{i}" for i in range(1, 18))
    with pytest.raises(SizeBoundExceededError) as exc_info:
        AvailabilitySummary(
            catalog_id="spicygov-test",
            version_id="v1",
            representation_id="rep1",
            source_version="sha256:abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
            measured_fields=("policy_area",),
            scope={"congress": 119},
            observation_time="2026-11-14T10:00:00Z",
            total_rows=100,
            sample_missing_keys=huge_sample,
        )
    assert "exceeds compact limit of 16" in str(exc_info.value)


def test_field_and_date_availability_sql_generation():
    """DocSpec summary SQL recipe generation produces valid DataFusion-compatible SQL."""
    field_sql = generate_field_availability_sql(
        table_name="bills",
        fields=["policy_area", "summary"],
        scope_predicate="congress = 119",
    )
    assert "COUNT(*) AS total_rows" in field_sql
    assert "policy_area_placed" in field_sql
    assert "policy_area_null" in field_sql
    assert "summary_empty_text" in field_sql
    assert "WHERE congress = 119" in field_sql

    date_sql = generate_date_availability_sql(
        table_name="comments",
        date_column="posted_date",
        granularity="month",
        scope_predicate="docket_id = 'ACF-2026-0595'",
    )
    assert "SUBSTR(CAST(posted_date AS VARCHAR), 1, 7) AS period" in date_sql
    assert "posted_date IS NOT NULL" in date_sql
    assert "GROUP BY 1" in date_sql
    assert "ORDER BY 1" in date_sql


# ===========================================================================
# 3. Typed Compound-Key Row Actions & Provenance Tests (ddk-pi9u)
# ===========================================================================


def test_typed_compound_key_exact_number_preservation():
    """Preserve large integer 9007199254740993 (> 2^53 - 1) as exact number representation."""
    large_int = 9007199254740993
    assert large_int > MAX_SAFE_INTEGER

    # Formatting as exact number wrapper
    wrapped = format_exact_number(large_int)
    assert wrapped == {"$number": "9007199254740993"}
    assert is_exact_number(wrapped)

    # Parsing preserves exact int without precision loss
    parsed = parse_exact_number(wrapped)
    assert parsed == 9007199254740993
    assert parsed != 9007199254740992  # IEEE 754 float would truncate 93 -> 92!

    context = RowActionContext(dataset_id="events", version_id="v1", representation_id="rep1")
    action = RowActionDefinition(
        id="inspect-event",
        label="Inspect Event by Exact ID",
        kind="inspect_row",
        context=context,
        parameters=(ParameterDeclaration(name="event_id", type="integer"),),
    )

    # Binding integer parameter with large int preserves {"$number": ...}
    bound = bind_row_action_parameters(action, {"event_id": large_int}, context)
    assert bound["event_id"] == {"$number": "9007199254740993"}


def test_composite_scope_missing_key_refusal():
    """Missing any composite key (e.g. session missing from roll call) refuses execution."""
    context = RowActionContext(dataset_id="votes", version_id="v1", representation_id="rep1")
    action = RowActionDefinition(
        id="lookup-vote",
        label="Lookup Roll Call Vote",
        kind="related_rows",
        context=context,
        recipe_id="urn:recipe:vote-lookup",
        parameters=(
            ParameterDeclaration(name="congress", type="integer"),
            ParameterDeclaration(name="session", type="integer"),
            ParameterDeclaration(name="roll_number", type="integer"),
        ),
        composite_scopes=(
            CompositeScopeRequirement(
                name="roll_call_scope",
                required_keys=("congress", "session", "roll_number"),
            ),
        ),
    )

    # Missing session: only congress + roll_number supplied
    row_with_missing_session = {"congress": 119, "roll_number": 99}
    with pytest.raises(MissingCompositeScopeError) as exc_info:
        bind_row_action_parameters(action, row_with_missing_session, context)
    assert "missing key(s): ['session']" in str(exc_info.value)
    assert "A missing key must not broaden a query" in str(exc_info.value)


def test_stale_or_changed_version_context_refusal():
    """Action configured for version v1 refuses execution when presented with context v2."""
    context_v1 = RowActionContext(dataset_id="rules", version_id="rules:v1", representation_id="rep1")
    context_v2 = RowActionContext(dataset_id="rules", version_id="rules:v2", representation_id="rep1")

    action = RowActionDefinition(
        id="rule-to-docket",
        label="View Parent Docket",
        kind="related_rows",
        context=context_v1,
        recipe_id="urn:recipe:docket-by-id",
        parameters=(ParameterDeclaration(name="docket_id", type="string"),),
    )

    # Invoking against context_v2 must raise StaleContextRefusalError
    with pytest.raises(StaleContextRefusalError) as exc_info:
        bind_row_action_parameters(action, {"docket_id": "ACF-2026-0595"}, invocation_context=context_v2)
    assert "cannot be executed in context (rules, rules:v2)" in str(exc_info.value)
    assert "Refusing stale/mismatched release context" in str(exc_info.value)


def test_pdf_text_offset_vs_byte_offset_locators_distinction():
    """PDF text offsets index UTF-8 character spans; byte offsets index file bytes; they cannot be confused."""
    # Positive text locator
    text_loc = SourceLocator(
        kind="pdf_text_offset",
        rendition="text",
        start_char=1024,
        end_char=2048,
    )
    assert text_loc.start_char == 1024
    assert text_loc.start_byte is None

    # Positive byte locator
    byte_loc = SourceLocator(
        kind="pdf_byte_offset",
        rendition="pdf",
        start_byte=4096,
        end_byte=8192,
    )
    assert byte_loc.start_byte == 4096
    assert byte_loc.start_char is None

    # Negative 1: pdf_text_offset with start_byte provided must be refused
    with pytest.raises(LocatorSemanticsError) as exc_info:
        SourceLocator(
            kind="pdf_text_offset",
            rendition="text",
            start_char=1024,
            end_char=2048,
            start_byte=1024,  # CONFUSION!
        )
    assert "indexes character spans in extracted UTF-8 text, not byte positions" in str(exc_info.value)

    # Negative 2: pdf_byte_offset with start_char provided must be refused
    with pytest.raises(LocatorSemanticsError) as exc_info:
        SourceLocator(
            kind="pdf_byte_offset",
            rendition="pdf",
            start_byte=4096,
            end_byte=8192,
            start_char=4096,  # CONFUSION!
        )
    assert "indexes raw file byte positions, not character offsets" in str(exc_info.value)


def test_join_provenance_shared_hash_or_concept_alone_refusal():
    """A shared hash or concept alone does NOT explain a join; an explicit rule is required."""
    contributor = ContributingRecord(
        dataset_id="house_votes",
        version_id="votes:v1",
        record_key={"vote_id": "119-house-2-99", "member_key": "P000197"},
    )

    # Negative 1: shared_hash alone without rule_id must be refused
    with pytest.raises(JoinProvenanceRefusalError) as exc_info:
        JoinExplanation(
            contributing_records=(contributor,),
            rule_id="",  # EMPTY RULE!
            rule_expression="",
            decision="confirmed",
            shared_hash="sha256:1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
        )
    assert "A shared hash or shared concept alone does not explain a join; an explicit rule_id is required" in str(exc_info.value)

    # Negative 2: shared_concept alone without rule_expression must be refused
    with pytest.raises(JoinProvenanceRefusalError) as exc_info:
        JoinExplanation(
            contributing_records=(contributor,),
            rule_id="rule:member-match",
            rule_expression="",  # EMPTY EXPRESSION!
            decision="confirmed",
            shared_concept="urn:ddk:legislative:concept:bioguide-id",
        )
    assert "an explicit rule_expression is required" in str(exc_info.value)

    # Negative 3: uncertain decision without explanation must be refused
    with pytest.raises(JoinProvenanceRefusalError) as exc_info:
        JoinExplanation(
            contributing_records=(contributor,),
            rule_id="rule:member-fuzzy-match",
            rule_expression="levenshtein(name, member_name) <= 2",
            decision="uncertain",
            uncertainty_reason=None,  # MISSING REASON!
        )
    assert "Join decision 'uncertain' requires an explicit uncertainty_reason" in str(exc_info.value)

    # Positive case: complete explicit join explanation
    valid_join = build_join_explanation(
        contributing_records=[contributor],
        rule_id="rule:house-roll-call-member-tally",
        rule_expression="members.bioguide_id = votes.member_key AND members.congress = votes.congress",
        decision="confirmed",
    )
    assert valid_join.rule_id == "rule:house-roll-call-member-tally"
    assert valid_join.decision == "confirmed"


def test_house_roll_99_pelosi_witness_action_and_outcome():
    """House roll 99 (Congress 119 session 2, member P000197) links to Clerk XML original and confirms No."""
    context = RowActionContext(
        dataset_id="roll-call-votes",
        version_id="e7cdd80d9eecbf13ce172ce076c9a5df77fd418c97fb80d13393ce6ab595ace0",
        representation_id="votes-parquet",
    )
    action, locator = build_house_roll_call_witness_action(
        context=context,
        congress=119,
        session=2,
        roll_number=99,
        member_key="P000197",
        source_uri="https://clerk.house.gov/evs/2026/roll099.xml",
        content_digest="b3a5d49dc951f4cb2826df10f5bd5eeff5c3f7526f553858ffcd6be09ed09a47",
        vote_position="No",
    )

    assert action.kind == "open_source_witness"
    assert locator.kind == "clerk_pointer"
    assert locator.details["vote_id"] == "119-house-2-99"
    assert locator.details["member_id"] == "P000197"
    assert locator.details["action"] == "No"

    # Validate binding from the selected row
    row_data = {
        "congress": 119,
        "session": 2,
        "roll_number": 99,
        "member_key": "P000197",
        "member_name": "Pelosi",
        "position": "No",
        "position_normalized": "nay",
        "vote_date": "2026-03-25",
        "result": "Passed",
    }
    bound = bind_row_action_parameters(action, row_data, context)
    assert bound["congress"] == 119
    assert bound["session"] == 2
    assert bound["roll_number"] == 99
    assert bound["member_key"] == "P000197"

    # Outcome resolution is singular (exactly 1 record returned)
    outcome = RowActionOutcome(
        status="singular",
        records=[row_data],
        source_witness={
            "uri": action.source_uri,
            "digest": action.content_digest,
            "locator": locator.details,
        },
    )
    assert outcome.status == "singular"
    assert len(outcome.records) == 1
    assert outcome.records[0]["position"] == "No"
    assert outcome.records[0]["position_normalized"] == "nay"


def test_row_action_outcome_classification_invariants():
    """Verify invariants for all outcome states (singular, multiple, missing, refused, withheld)."""
    # singular with 2 records must raise
    with pytest.raises(RowActionError) as exc_info:
        RowActionOutcome(status="singular", records=[{"id": 1}, {"id": 2}])
    assert "status='singular' requires exactly 1 record" in str(exc_info.value)

    # multiple with 1 record must raise
    with pytest.raises(RowActionError) as exc_info:
        RowActionOutcome(status="multiple", records=[{"id": 1}])
    assert "status='multiple' requires >1 matching records" in str(exc_info.value)

    # missing with 1 record must raise
    with pytest.raises(RowActionError) as exc_info:
        RowActionOutcome(status="missing", records=[{"id": 1}])
    assert "status='missing' requires 0 records" in str(exc_info.value)

    # refused without refusal_code must raise
    with pytest.raises(RowActionError) as exc_info:
        RowActionOutcome(status="refused", refusal_code=None, refusal_reason="Unauthorized")
    assert "status='refused' requires both refusal_code and refusal_reason" in str(exc_info.value)

    # withheld without refusal_reason must raise
    with pytest.raises(RowActionError) as exc_info:
        RowActionOutcome(status="withheld", refusal_reason=None)
    assert "status='withheld' requires a refusal_reason" in str(exc_info.value)
