"""Canonical scoped cross-product key definitions and domain test suite (ddk-v2x8).

Tests pure domain helpers, canonical key normalizers, session-scoped roll call resolution,
Bioguide member identity, GovInfo packages, FEC relationships, and offline DDK catalog
format-conflict detection (CATALOG-KEY-FORMAT-CONFLICT).
Zero shadow registries, zero legacy Parquet copies.
"""

from hashlib import sha256
import json
from pathlib import Path
import pytest

from ddk.catalog import assemble_catalog
from ddk.documents import validate_document
from ddk.keys import (
    BIOGUIDE_DEFINITION,
    BIOGUIDE_PATTERN,
    CANONICAL_BILL_DEFINITION,
    CANONICAL_BILL_PATTERN,
    FEC_CANDIDATE_DEFINITION,
    FEC_CANDIDATE_PATTERN,
    FEC_COMMITTEE_DEFINITION,
    FEC_COMMITTEE_PATTERN,
    GOVINFO_PACKAGE_DEFINITION,
    GOVINFO_PACKAGE_PATTERN,
    INVERTED_BILL_DEFINITION,
    INVERTED_BILL_PATTERN,
    ROLL_CALL_DEFINITION,
    ROLL_CALL_PATTERN,
    URI_PREFIX_BILL,
    URI_PREFIX_MEMBER,
    URI_PREFIX_ROLL_CALL,
    URI_PREFIX_SPICYGOV_COMMENT,
    URI_PREFIX_SPICYGOV_DOCKET,
    URI_PREFIX_SPICYGOV_DOCUMENT,
    WIKIDATA_BIOGUIDE_ID,
    WIKIDATA_BILL_ID,
    BillKey,
    BioguideKey,
    FecCandidateKey,
    FecCommitteeKey,
    GovInfoPackageKey,
    KeyErrorDiagnostic,
    RegulatoryCommentKey,
    RegulatoryDocketKey,
    RegulatoryDocumentKey,
    RollCallKey,
    CONCEPT_REGULATORY_LEGISLATIVE_BRIDGE,
    URI_PREFIX_REGULATORY_LEGISLATIVE_BRIDGE,
    REGULATORY_LEGISLATIVE_BRIDGE_DEFINITION,
    RegulatoryLegislativeBridgeKey,
)


def _codes(report: dict) -> set[str]:
    return {diag["code"] for check in report.get("checks", ()) for diag in check.get("diagnostics", ())}


def _write_json(path: Path, payload: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return path


# ---------------------------------------------------------------------------
# 1. Legislative Bill Key Domain Tests: Canonical (119-hr-1) vs Inverted (hr1-119)
# ---------------------------------------------------------------------------

def test_canonical_bill_key_parsing_and_normalization():
    # Canonical parsing
    b1 = BillKey.parse("119-hr-1")
    assert b1.congress == 119
    assert b1.bill_type == "hr"
    assert b1.bill_number == 1
    assert b1.canonical_id == "119-hr-1"
    assert b1.legacy_inverted_id == "hr1-119"

    # Legacy inverted parsing normalizes to canonical
    b2 = BillKey.parse("hr1-119")
    assert b2.congress == 119
    assert b2.bill_type == "hr"
    assert b2.bill_number == 1
    assert b2.canonical_id == "119-hr-1"
    assert b1 == b2

    # Mixed case and whitespace handling
    b3 = BillKey.parse("  118-S-222  ")
    assert b3.congress == 118
    assert b3.bill_type == "s"
    assert b3.bill_number == 222
    assert b3.canonical_id == "118-s-222"

    b4 = BillKey.parse("S222-118")
    assert b4 == b3


def test_bill_key_all_chambers_and_types():
    expected_types = ["hr", "s", "hjres", "sjres", "hconres", "sconres", "hres", "sres"]
    for btype in expected_types:
        canonical_str = f"117-{btype}-42"
        inverted_str = f"{btype}42-117"
        key_can = BillKey.parse(canonical_str)
        key_inv = BillKey.parse(inverted_str)
        assert key_can == key_inv
        assert key_can.bill_type == btype
        assert key_can.canonical_id == canonical_str


def test_bill_key_invalid_inputs_raise_diagnostics():
    bad_inputs = [
        ("invalid", "KEY-BILL-FORMAT"),
        ("119-unknown-1", "KEY-BILL-TYPE-INVALID"),
        ("0-hr-1", "KEY-BILL-CONGRESS-INVALID"),
        ("119-hr-0", "KEY-BILL-NUMBER-INVALID"),
        ("hr-119", "KEY-BILL-FORMAT"),
        ("", "KEY-BILL-FORMAT"),
    ]
    for raw, expected_code in bad_inputs:
        with pytest.raises(KeyErrorDiagnostic) as exc:
            BillKey.parse(raw)
        assert exc.value.code == expected_code


# ---------------------------------------------------------------------------
# 2. Roll-Call Key Domain Tests: Required Session Scope and Collision Avoidance
# ---------------------------------------------------------------------------

def test_roll_call_key_parsing_and_session_scope():
    rc = RollCallKey.parse("119-house-2-99")
    assert rc.congress == 119
    assert rc.chamber == "house"
    assert rc.session == 2
    assert rc.roll_number == 99
    assert rc.canonical_id == "119-house-2-99"

    # Senate roll call in session 1
    rc_sen = RollCallKey.parse("118-senate-1-450")
    assert rc_sen.congress == 118
    assert rc_sen.chamber == "senate"
    assert rc_sen.session == 1
    assert rc_sen.roll_number == 450
    assert rc_sen.canonical_id == "118-senate-1-450"


def test_roll_call_session_collision_demonstration():
    """Prove why session scope is mandatory in legislative vote keys.

    In both the House and Senate, vote numbering resets to 1 at the beginning of each
    calendar year (session). In a 2-year Congress, roll call #99 occurs in BOTH Session 1
    and Session 2. Without session, `119-house-99` is an unresolvable collision.
    """
    session1_vote = RollCallKey(congress=119, chamber="house", session=1, roll_number=99)
    session2_vote = RollCallKey(congress=119, chamber="house", session=2, roll_number=99)

    assert session1_vote != session2_vote
    assert session1_vote.canonical_id == "119-house-1-99"
    assert session2_vote.canonical_id == "119-house-2-99"
    # An ambiguous key lacking session cannot be parsed as a valid RollCallKey
    with pytest.raises(KeyErrorDiagnostic) as exc:
        RollCallKey.parse("119-house-99")
    assert exc.value.code == "KEY-ROLL-FORMAT"


def test_roll_call_invalid_inputs_raise_diagnostics():
    bad_inputs = [
        ("119-joint-1-10", "KEY-ROLL-CHAMBER-INVALID"),
        ("119-house-3-10", "KEY-ROLL-SESSION-INVALID"),
        ("0-house-1-10", "KEY-ROLL-CONGRESS-INVALID"),
        ("119-house-1-0", "KEY-ROLL-NUMBER-INVALID"),
        ("not-a-roll-call", "KEY-ROLL-FORMAT"),
    ]
    for raw, expected_code in bad_inputs:
        with pytest.raises(KeyErrorDiagnostic) as exc:
            RollCallKey.parse(raw)
        assert exc.value.code == expected_code


# ---------------------------------------------------------------------------
# 3. Bioguide Member Key Domain Tests: Lifelong Person Identity
# ---------------------------------------------------------------------------

def test_bioguide_key_parsing_and_normalization():
    # Nancy Pelosi
    bio = BioguideKey.parse("P000197")
    assert bio.bioguide_id == "P000197"
    assert bio.canonical_id == "P000197"

    # Lowercase input normalizes to standard uppercase
    bio_lower = BioguideKey.parse("p000197")
    assert bio_lower.bioguide_id == "P000197"
    assert bio_lower == bio

    # Whitespace trimming
    bio_ws = BioguideKey.parse("  S000148  ")
    assert bio_ws.bioguide_id == "S000148"


def test_bioguide_invalid_inputs_raise_diagnostics():
    bad_inputs = [
        "1234567",     # No leading letter
        "PP00197",     # Two letters
        "P197",        # Too short
        "P0000197",    # Too long
        "",            # Empty
        "P00019A",     # Letter in number portion
    ]
    for raw in bad_inputs:
        with pytest.raises(KeyErrorDiagnostic) as exc:
            BioguideKey.parse(raw)
        assert exc.value.code == "KEY-BIOGUIDE-FORMAT"


# ---------------------------------------------------------------------------
# 4. GPO GovInfo Package Key Domain Tests
# ---------------------------------------------------------------------------

def test_govinfo_package_key_parsing():
    bills_pkg = GovInfoPackageKey.parse("BILLS-119hr1ih")
    assert bills_pkg.collection == "BILLS"
    assert bills_pkg.package_id == "119hr1ih"
    assert bills_pkg.canonical_id == "BILLS-119hr1ih"

    chrg_pkg = GovInfoPackageKey.parse("CHRG-118hhrg54321")
    assert chrg_pkg.collection == "CHRG"
    assert chrg_pkg.package_id == "118hhrg54321"

    crpt_pkg = GovInfoPackageKey.parse("CRPT-118hrpt10")
    assert crpt_pkg.collection == "CRPT"
    assert crpt_pkg.package_id == "118hrpt10"

    crec_pkg = GovInfoPackageKey.parse("CREC-2026-11-13")
    assert crec_pkg.collection == "CREC"
    assert crec_pkg.package_id == "2026-11-13"


def test_govinfo_invalid_inputs_raise_diagnostics():
    bad_inputs = [
        ("NOPARTS", "KEY-GOVINFO-PARTS"),
        ("X-1", "KEY-GOVINFO-FORMAT"),  # Collection prefix too short (< 3 chars)
    ]
    for raw, expected_code in bad_inputs:
        with pytest.raises(KeyErrorDiagnostic) as exc:
            GovInfoPackageKey.parse(raw)
        assert exc.value.code == expected_code


# ---------------------------------------------------------------------------
# 5. FEC Candidate & Committee Key Domain Tests: Office & Multi-Cycle Scope
# ---------------------------------------------------------------------------

def test_fec_candidate_and_committee_keys():
    # House candidate: H + 1 digit (cycle/state) + 2 state + 5 digits
    h_cand = FecCandidateKey.parse("H6CA05025")
    assert h_cand.candidate_id == "H6CA05025"
    assert h_cand.office == "house"

    # Senate candidate
    s_cand = FecCandidateKey.parse("S2NY00094")
    assert s_cand.candidate_id == "S2NY00094"
    assert s_cand.office == "senate"

    # Presidential candidate
    p_cand = FecCandidateKey.parse("P80001571")
    assert p_cand.candidate_id == "P80001571"
    assert p_cand.office == "president"

    # Committee ID
    comm = FecCommitteeKey.parse("C00123456")
    assert comm.committee_id == "C00123456"
    assert comm.canonical_id == "C00123456"


def test_fec_many_to_one_bioguide_mapping_model():
    """Demonstrate the Many-to-One cardinality from FEC candidate IDs to one Bioguide ID.

    A member of Congress who served in the House and later ran for Senate or President
    holds distinct FEC candidate IDs across those candidacies, but a single lifelong
    Bioguide ID.
    """
    house_candidacy = FecCandidateKey.parse("H6CA05025")
    senate_candidacy = FecCandidateKey.parse("S6CA00123")
    bioguide_member = BioguideKey.parse("P000197")

    # Both FEC keys refer to different campaigns, but join to the same person
    assert house_candidacy.candidate_id != senate_candidacy.candidate_id
    candidate_to_member_map = {
        house_candidacy.candidate_id: bioguide_member.canonical_id,
        senate_candidacy.candidate_id: bioguide_member.canonical_id,
    }
    assert candidate_to_member_map[house_candidacy.candidate_id] == "P000197"
    assert candidate_to_member_map[senate_candidacy.candidate_id] == "P000197"


def test_fec_invalid_keys_raise_diagnostics():
    bad_cands = ["X6CA05025", "H6CA0502", "H6CA0502599", ""]
    for raw in bad_cands:
        with pytest.raises(KeyErrorDiagnostic) as exc:
            FecCandidateKey.parse(raw)
        assert exc.value.code == "KEY-FEC-CANDIDATE-FORMAT"

    bad_comms = ["D00123456", "C0012345", "C0012345678", ""]
    for raw in bad_comms:
        with pytest.raises(KeyErrorDiagnostic) as exc:
            FecCommitteeKey.parse(raw)
        assert exc.value.code == "KEY-FEC-COMMITTEE-FORMAT"


# ---------------------------------------------------------------------------
# 6. DDK Catalog Assembly: Key Format Conflict Detection Without Opening Payloads
# ---------------------------------------------------------------------------

def test_ddk_catalog_flags_bill_key_format_conflict_offline(tmp_path):
    """Verify that when Stack A declares canonical `119-hr-1` and Stack B declares inverted `hr1-119`,

    DDK's offline checker rejects the relationship with `CATALOG-KEY-FORMAT-CONFLICT`
    WITHOUT opening or copying any Parquet payloads.
    """
    root_a = tmp_path / "catalog_a"
    root_b = tmp_path / "catalog_b"

    # Stack A defines canonical bill key
    _write_json(root_a / "definitions" / "bill-id.json", CANONICAL_BILL_DEFINITION)
    _write_json(root_a / "datasets" / "bills.odcs.json", {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:bills:contract",
        "version": "1.0.0",
        "name": "Bills",
        "status": "active",
        "schema": [{
            "id": "bills",
            "name": "bills",
            "logicalType": "object",
            "physicalType": "table",
            "properties": [{
                "name": "bill_id",
                "logicalType": "string",
                "logicalTypeOptions": {"pattern": CANONICAL_BILL_PATTERN},
                "authoritativeDefinitions": [{"type": "definition", "url": "../definitions/bill-id.json"}],
            }],
        }],
    })
    _write_json(root_a / "catalog" / "product.odps.json", {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:bills:product",
        "version": "1.0.0",
        "name": "Bills Product",
        "status": "active",
        "description": {"purpose": "Bills"},
        "outputPorts": [{"name": "bills", "contractId": "urn:test:bills:contract", "version": "1.0.0"}],
    })
    _write_json(root_a / "project.ddk.json", {
        "specVersion": "0.1",
        "kind": "project",
        "id": "urn:test:bills:project",
        "version": "1.0.0",
        "artifacts": {
            "bills": {
                "kind": "dataset",
                "path": "datasets/bills.odcs.json",
                "object": "bills",
                "catalogId": "urn:test:bills:dataset:bills",
                "role": "source_record",
            },
            "bill-id": {"kind": "definition", "path": "definitions/bill-id.json"},
            "prod": {"kind": "product", "path": "catalog/product.odps.json"},
        },
        "requiredChecks": ["core.documents", "core.references", "core.graph", "core.datasets", "core.policies"],
        "catalog": {
            "id": "urn:test:bills:catalog",
            "ports": [{"product": "prod", "direction": "output", "port": "bills", "version": "1.0.0", "dataset": "bills"}],
        },
    })
    _write_json(root_a / "catalog" / "metadata.json", {
        "illustrative": True,
        "sources": [],
        "versions": [{
            "id": "urn:test:bills:version:v1",
            "dataset": "bills",
            "reference": {"scheme": "urn:test:scheme", "authority": "https://test.example.org", "value": "v1"},
            "retention": "present",
            "scope": "test",
            "record": {"uri": "https://test.example.org/rec"},
            "sources": [],
        }],
        "representations": [{
            "id": "urn:test:bills:rep:v1",
            "version": "urn:test:bills:version:v1",
            "kind": "file",
            "availability": "available",
            "location": "file:///test/bills.parquet",
            "record": {"uri": "https://test.example.org/rec"},
        }],
        "releases": [{
            "id": "urn:test:bills:release:r1",
            "reference": {"scheme": "urn:test:release", "authority": "https://test.example.org", "value": "r1"},
            "members": ["urn:test:bills:version:v1"],
            "membership": "complete",
            "record": {"uri": "https://test.example.org/rec"},
        }],
        "selections": [{
            "authority": "https://test.example.org",
            "purpose": "published",
            "release": "urn:test:bills:release:r1",
            "observedAt": "2026-11-14T00:00:00Z",
            "record": {"uri": "https://test.example.org/rec"},
        }],
    })

    res_a = assemble_catalog(root_a / "project.ddk.json", metadata=root_a / "catalog" / "metadata.json", metadata_adapter="example")
    assert res_a.report["decision"] == "passed", res_a.report
    pin_a = sha256(res_a.artifacts["catalog.lock.json"]).hexdigest()
    out_a = tmp_path / "out_a"
    out_a.mkdir(parents=True, exist_ok=True)
    for rel, body in res_a.artifacts.items():
        (out_a / rel).parent.mkdir(parents=True, exist_ok=True)
        (out_a / rel).write_bytes(body)

    # Stack B defines legacy inverted bill key (`hr1-119`)
    _write_json(root_b / "definitions" / "inverted-bill.json", INVERTED_BILL_DEFINITION)
    _write_json(root_b / "datasets" / "actions.odcs.json", {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:actions:contract",
        "version": "1.0.0",
        "name": "Actions",
        "status": "active",
        "schema": [{
            "id": "actions",
            "name": "actions",
            "logicalType": "object",
            "physicalType": "table",
            "properties": [{
                "name": "referenced_bill",
                "logicalType": "string",
                "logicalTypeOptions": {"pattern": INVERTED_BILL_PATTERN},
                "authoritativeDefinitions": [{"type": "definition", "url": "../definitions/inverted-bill.json"}],
            }],
        }],
    })
    _write_json(root_b / "catalog" / "product.odps.json", {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:actions:product",
        "version": "1.0.0",
        "name": "Actions Product",
        "status": "active",
        "description": {"purpose": "Actions"},
        "outputPorts": [{"name": "actions", "contractId": "urn:test:actions:contract", "version": "1.0.0"}],
    })
    _write_json(root_b / "project.ddk.json", {
        "specVersion": "0.1",
        "kind": "project",
        "id": "urn:test:actions:project",
        "version": "1.0.0",
        "artifacts": {
            "actions": {
                "kind": "dataset",
                "path": "datasets/actions.odcs.json",
                "object": "actions",
                "catalogId": "urn:test:actions:dataset:actions",
                "role": "source_record",
            },
            "inverted-bill": {"kind": "definition", "path": "definitions/inverted-bill.json"},
            "prod": {"kind": "product", "path": "catalog/product.odps.json"},
        },
        "requiredChecks": ["core.documents", "core.references", "core.graph", "core.datasets", "core.policies"],
        "catalog": {
            "id": "urn:test:actions:catalog",
            "imports": {
                "legislative": {
                    "id": "urn:test:bills:catalog",
                    "audience": "local",
                    "lockSha256": pin_a,
                }
            },
            "ports": [{"product": "prod", "direction": "output", "port": "actions", "version": "1.0.0", "dataset": "actions"}],
            "relationships": [{
                "id": "urn:test:rel:action-bill",
                "source": {"dataset": "actions", "paths": [[{"field": "referenced_bill"}]]},
                "target": {"catalog": "legislative", "dataset": "bills", "paths": [[{"field": "bill_id"}]]},
                "match": "equal",
                "cardinality": "many_to_one",
                "scope": "version_pair",
                "resolution": "required",
                "meaning": "Join action to peer bill.",
                "nulls": "reject",
            }],
        },
    })
    _write_json(root_b / "catalog" / "metadata.json", {
        "illustrative": True,
        "sources": [],
        "versions": [{
            "id": "urn:test:actions:version:v1",
            "dataset": "actions",
            "reference": {"scheme": "urn:test:scheme", "authority": "https://test.example.org", "value": "v1"},
            "retention": "present",
            "scope": "test",
            "record": {"uri": "https://test.example.org/rec"},
            "sources": [],
        }],
        "representations": [{
            "id": "urn:test:actions:rep:v1",
            "version": "urn:test:actions:version:v1",
            "kind": "file",
            "availability": "available",
            "location": "file:///test/actions.parquet",
            "record": {"uri": "https://test.example.org/rec"},
        }],
        "releases": [{
            "id": "urn:test:actions:release:r1",
            "reference": {"scheme": "urn:test:release", "authority": "https://test.example.org", "value": "r1"},
            "members": ["urn:test:actions:version:v1"],
            "membership": "complete",
            "record": {"uri": "https://test.example.org/rec"},
        }],
        "selections": [{
            "authority": "https://test.example.org",
            "purpose": "published",
            "release": "urn:test:actions:release:r1",
            "observedAt": "2026-11-14T00:00:00Z",
            "record": {"uri": "https://test.example.org/rec"},
        }],
    })

    # Attempting to join mismatched patterns MUST fail offline with CATALOG-KEY-FORMAT-CONFLICT
    mismatched = assemble_catalog(
        root_b / "project.ddk.json",
        metadata=root_b / "catalog" / "metadata.json",
        metadata_adapter="example",
        peer_catalogs={"legislative": out_a},
    )
    assert mismatched.report["decision"] == "failed"
    assert "CATALOG-KEY-FORMAT-CONFLICT" in _codes(mismatched.report)

    # Harmonizing Stack B to use the CANONICAL_BILL_PATTERN eliminates the conflict completely
    _write_json(root_b / "definitions" / "inverted-bill.json", CANONICAL_BILL_DEFINITION)
    _write_json(root_b / "datasets" / "actions.odcs.json", {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:actions:contract",
        "version": "1.0.0",
        "name": "Actions",
        "status": "active",
        "schema": [{
            "id": "actions",
            "name": "actions",
            "logicalType": "object",
            "physicalType": "table",
            "properties": [{
                "name": "referenced_bill",
                "logicalType": "string",
                "logicalTypeOptions": {"pattern": CANONICAL_BILL_PATTERN},
                "authoritativeDefinitions": [{"type": "definition", "url": "../definitions/inverted-bill.json"}],
            }],
        }],
    })

    harmonized = assemble_catalog(
        root_b / "project.ddk.json",
        metadata=root_b / "catalog" / "metadata.json",
        metadata_adapter="example",
        peer_catalogs={"legislative": out_a},
    )
    assert harmonized.report["decision"] == "passed"
    assert "CATALOG-KEY-FORMAT-CONFLICT" not in _codes(harmonized.report)
    assert not validate_document(harmonized.catalog)


# ---------------------------------------------------------------------------
# 7. Formal URI Schemes and Regulatory Cross-Product Keys (Finding 10)
# ---------------------------------------------------------------------------

def test_formal_uri_schemes_and_regulatory_keys():
    # Bill URI parsing
    b = BillKey.parse("urn:congress:bill:119-hr-1")
    assert b.canonical_id == "119-hr-1"
    assert b.uri == "urn:congress:bill:119-hr-1"

    # Roll call URI parsing
    rc = RollCallKey.parse("urn:congress:rollcall:119-house-2-99")
    assert rc.canonical_id == "119-house-2-99"
    assert rc.uri == "urn:congress:rollcall:119-house-2-99"

    # Member URI parsing
    mem = BioguideKey.parse("urn:congress:member:bioguide:P000197")
    assert mem.canonical_id == "P000197"
    assert mem.uri == "urn:congress:member:bioguide:P000197"

    # GPO Package URI parsing
    pkg = GovInfoPackageKey.parse("urn:gpo:package:BILLS:119hr1ih")
    assert pkg.canonical_id == "BILLS-119hr1ih"
    assert pkg.uri == "urn:gpo:package:BILLS:119hr1ih"

    # FEC Candidate URI parsing
    cand = FecCandidateKey.parse("urn:fec:candidate:H6CA05025")
    assert cand.canonical_id == "H6CA05025"
    assert cand.uri == "urn:fec:candidate:H6CA05025"

    # FEC Committee URI parsing
    comm = FecCommitteeKey.parse("urn:fec:committee:C00123456")
    assert comm.canonical_id == "C00123456"
    assert comm.uri == "urn:fec:committee:C00123456"

    # Regulatory Docket URI parsing
    docket = RegulatoryDocketKey.parse("urn:spicygov:docket:ACF-2026-0595")
    assert docket.canonical_id == "ACF-2026-0595"
    assert docket.uri == "urn:spicygov:docket:ACF-2026-0595"

    docket_raw = RegulatoryDocketKey.parse("EPA-HQ-OAR-2021-0317")
    assert docket_raw.canonical_id == "EPA-HQ-OAR-2021-0317"
    assert docket_raw.uri == "urn:spicygov:docket:EPA-HQ-OAR-2021-0317"

    # Case-insensitive URN scheme/NID per RFC 8141 and regulatory document/comment keys
    assert BillKey.parse("URN:CONGRESS:BILL:119-HR-1").canonical_id == "119-hr-1"
    assert BioguideKey.parse("URN:CONGRESS:MEMBER:BIOGUIDE:p000197").canonical_id == "P000197"
    assert GovInfoPackageKey.parse("URN:GPO:PACKAGE:bills:119hr1ih").canonical_id == "BILLS-119hr1ih"
    doc_key = RegulatoryDocumentKey.parse("URN:SPICYGOV:DOCUMENT:acf-2026-0595-0001")
    assert doc_key.canonical_id == "ACF-2026-0595-0001"
    assert doc_key.docket_id == "ACF-2026-0595"
    assert doc_key.uri == f"{URI_PREFIX_SPICYGOV_DOCUMENT}ACF-2026-0595-0001"
    comment_key = RegulatoryCommentKey.parse(f"{URI_PREFIX_SPICYGOV_COMMENT}EPA-HQ-OAR-2021-0317-0002")
    assert comment_key.canonical_id == "EPA-HQ-OAR-2021-0317-0002"
    assert comment_key.docket_id == "EPA-HQ-OAR-2021-0317"
    assert comment_key.uri == f"{URI_PREFIX_SPICYGOV_COMMENT}EPA-HQ-OAR-2021-0317-0002"


def test_regulatory_legislative_bridge_keys_and_joins(tmp_path: Path):
    # Parsing bridge key from strings, URIs, and components
    bridge1 = RegulatoryLegislativeBridgeKey.parse("ACF-2026-0595:119-hr-1")
    assert bridge1.canonical_id == "ACF-2026-0595:119-hr-1"
    assert bridge1.docket_key.canonical_id == "ACF-2026-0595"
    assert bridge1.bill_key.canonical_id == "119-hr-1"
    assert bridge1.relationship_type == "statutory_authority"
    assert bridge1.uri == "urn:ddk:bridge:reg-leg:ACF-2026-0595:119-hr-1"

    # From URI
    bridge2 = RegulatoryLegislativeBridgeKey.parse("urn:ddk:bridge:reg-leg:EPA-HQ-OAR-2021-0317:117-hr-5376", relationship_type="enabling_statute")
    assert bridge2.canonical_id == "EPA-HQ-OAR-2021-0317:117-hr-5376"
    assert bridge2.relationship_type == "enabling_statute"
    assert bridge2.bill_key.congress == 117
    assert bridge2.bill_key.bill_type == "hr"
    assert bridge2.bill_key.bill_number == 5376

    # Normalization and validation: invalid formats refuse
    with pytest.raises(KeyErrorDiagnostic) as exc:
        RegulatoryLegislativeBridgeKey.parse("ACF-2026-0595")
    assert exc.value.code == "KEY-BRIDGE-FORMAT"

    with pytest.raises(KeyErrorDiagnostic) as exc:
        RegulatoryLegislativeBridgeKey.parse("INVALID:119-hr-1")
    assert exc.value.code == "KEY-DOCKET-FORMAT"

    with pytest.raises(KeyErrorDiagnostic) as exc:
        RegulatoryLegislativeBridgeKey.parse("ACF-2026-0595:invalid-bill")
    assert exc.value.code == "KEY-BILL-FORMAT"

    # Schema definition validation
    assert REGULATORY_LEGISLATIVE_BRIDGE_DEFINITION["logicalType"] == "object"
    assert any(p["vendor"] == "ddk" and p["property"] == "concept" and p["value"] == CONCEPT_REGULATORY_LEGISLATIVE_BRIDGE
               for p in REGULATORY_LEGISLATIVE_BRIDGE_DEFINITION["customProperties"])

    # Cross-catalog join test using bridge definition
    root = tmp_path / "bridge_test"
    _write_json(root / "project.ddk.json", {
        "specVersion": "0.1",
        "kind": "project",
        "id": "urn:test:bridge:project",
        "version": "1.0.0",
        "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
        "artifacts": {
            "bridge": {
                "kind": "dataset",
                "path": "datasets/bridge.odcs.json",
                "object": "bridge",
                "catalogId": "urn:test:bridge:dataset:bridge",
                "role": "derived",
            },
            "prod": {"kind": "product", "path": "catalog/product.odps.json"},
        },
        "catalog": {
            "id": "urn:test:bridge:catalog",
            "ports": [{"product": "prod", "direction": "output", "port": "bridge", "version": "1.0.0", "dataset": "bridge"}],
        },
    })
    _write_json(root / "catalog" / "product.odps.json", {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:bridge:product",
        "version": "1.0.0",
        "name": "Bridge Product",
        "status": "active",
        "description": {"purpose": "Regulatory Legislative Bridge"},
        "outputPorts": [{"name": "bridge", "version": "1.0.0", "contractId": "urn:test:bridge:contract"}],
    })
    _write_json(root / "catalog" / "metadata.json", {
        "illustrative": True,
        "sources": [],
        "versions": [{
            "id": "urn:test:bridge:version:v1",
            "dataset": "bridge",
            "reference": {"scheme": "urn:test:scheme", "authority": "https://test.example.org", "value": "v1"},
            "retention": "present",
            "scope": "test",
            "record": {"uri": "https://test.example.org/rec"},
            "sources": [],
        }],
        "representations": [{
            "id": "urn:test:bridge:rep:v1",
            "version": "urn:test:bridge:version:v1",
            "kind": "file",
            "availability": "available",
            "location": "file:///test/bridge.parquet",
            "record": {"uri": "https://test.example.org/rec"},
        }],
        "releases": [],
        "selections": [],
    })
    _write_json(root / "datasets" / "bridge.odcs.json", {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:bridge:contract",
        "version": "1.0.0",
        "name": "Regulatory Legislative Bridge",
        "status": "active",
        "schema": [{
            "id": "bridge",
            "name": "bridge",
            "logicalType": "object",
            "physicalType": "table",
            "properties": REGULATORY_LEGISLATIVE_BRIDGE_DEFINITION["properties"],
        }],
    })

    assembled = assemble_catalog(
        root / "project.ddk.json",
        metadata=root / "catalog" / "metadata.json",
        metadata_adapter="example",
    )
    assert assembled.report["decision"] == "passed"
    assert not validate_document(assembled.catalog)

