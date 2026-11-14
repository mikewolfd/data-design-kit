"""Canonical scoped cross-product key definitions and pure domain helpers (ddk-v2x8).

Authoritative definitions, URI namespace schemas, and domain normalizers for:
- Legislative bills: canonical `119-hr-1` vs legacy/inverted `hr1-119`
- Roll-call votes: scoped `119-house-2-99` (with required session context)
- Member biography: Bioguide `P000197`
- GPO GovInfo packages: `BILLS-119hr1ih`, `CHRG-118hhrg54321`, `CRPT-118hrpt10`
- Campaign finance: FEC candidate (`H6CA05025`) and committee (`C00123456`) keys
- Regulatory dockets & comments: `ACF-2026-0595`, `ACF-2026-0595-0001`, `ACF-2026-0595-0002`

These helpers and definitions are authored once for shared use by SpicyGov, Congress,
and DDK catalogs without shadow registries or duplicate Parquet copies.
"""

from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Literal

# Canonical regex patterns for ODCS definitions and catalog contracts
CANONICAL_BILL_PATTERN = r"^[0-9]+-(hr|s|hjres|sjres|hconres|sconres|hres|sres)-[0-9]+$"
INVERTED_BILL_PATTERN = r"^(hr|s|hjres|sjres|hconres|sconres|hres|sres)[0-9]+-[0-9]+$"
ROLL_CALL_PATTERN = r"^[0-9]+-(house|senate)-[1-2]-[0-9]+$"
BIOGUIDE_PATTERN = r"^[A-Z][0-9]{6}$"
GOVINFO_PACKAGE_PATTERN = r"^[A-Z]{3,8}-[0-9]{3,4}[a-z0-9_.-]+$"
FEC_CANDIDATE_PATTERN = r"^[HSP][0-9][A-Z0-9]{2}[0-9]{5}$"
FEC_COMMITTEE_PATTERN = r"^C[0-9]{8}$"
REGULATORY_DOCKET_PATTERN = r"^[A-Z0-9]+(-[A-Z0-9]+)*-[0-9]{4}-[A-Z0-9_.-]+$"
REGULATORY_DOCUMENT_PATTERN = r"^[A-Z0-9]+(-[A-Z0-9]+)*-[0-9]{4}-[0-9]{4,}-[0-9]{4,}$"
REGULATORY_COMMENT_PATTERN = REGULATORY_DOCUMENT_PATTERN

# Concept URNs and external authority links
WIKIDATA_BILL_ID = "https://www.wikidata.org/entity/P1157"
WIKIDATA_BIOGUIDE_ID = "https://www.wikidata.org/entity/P1153"

CONCEPT_BILL_ID = "urn:ddk:legislative:concept:bill-id"
CONCEPT_ROLL_CALL_ID = "urn:ddk:legislative:concept:roll-call-id"
CONCEPT_BIOGUIDE_ID = "urn:ddk:legislative:concept:bioguide-id"
CONCEPT_GOVINFO_PACKAGE_ID = "urn:ddk:gpo:concept:package-id"
CONCEPT_FEC_CANDIDATE_ID = "urn:ddk:fec:concept:candidate-id"
CONCEPT_FEC_COMMITTEE_ID = "urn:ddk:fec:concept:committee-id"
CONCEPT_REGULATORY_DOCKET_ID = "urn:ddk:regulatory:concept:docket-id"
CONCEPT_REGULATORY_DOCUMENT_ID = "urn:ddk:regulatory:concept:document-id"
CONCEPT_REGULATORY_COMMENT_ID = "urn:ddk:regulatory:concept:comment-id"
CONCEPT_REGULATORY_LEGISLATIVE_BRIDGE = "urn:ddk:bridge:concept:regulatory-legislative"

# Formal URI Namespace prefixes (Finding 10)
URI_PREFIX_BILL = "urn:congress:bill:"
URI_PREFIX_ROLL_CALL = "urn:congress:rollcall:"
URI_PREFIX_MEMBER = "urn:congress:member:bioguide:"
URI_PREFIX_GPO_PACKAGE = "urn:gpo:package:"
URI_PREFIX_FEC_CANDIDATE = "urn:fec:candidate:"
URI_PREFIX_FEC_COMMITTEE = "urn:fec:committee:"
URI_PREFIX_SPICYGOV_DOCKET = "urn:spicygov:docket:"
URI_PREFIX_SPICYGOV_DOCUMENT = "urn:spicygov:document:"
URI_PREFIX_SPICYGOV_COMMENT = "urn:spicygov:comment:"
URI_PREFIX_REGULATORY_LEGISLATIVE_BRIDGE = "urn:ddk:bridge:reg-leg:"

VALID_BILL_TYPES = frozenset({"hr", "s", "hjres", "sjres", "hconres", "sconres", "hres", "sres"})
VALID_CHAMBERS = frozenset({"house", "senate"})


def _strip_uri_prefix(raw: str, prefix: str) -> str:
    """Trim whitespace and remove a case-insensitive URN prefix per RFC 8141 §3.1."""
    cleaned = raw.strip()
    if cleaned.lower().startswith(prefix.lower()):
        return cleaned[len(prefix):]
    return cleaned


class KeyErrorDiagnostic(ValueError):
    """Raised when a key string fails domain validation or normalization."""
    def __init__(self, code: str, message: str, key_value: str):
        super().__init__(f"[{code}] {message}: {key_value!r}")
        self.code = code
        self.key_value = key_value


@dataclass(frozen=True)
class BillKey:
    """Canonical federal bill key representing a legislative measure in a specific Congress."""
    congress: int
    bill_type: str
    bill_number: int

    def __post_init__(self):
        if self.congress < 1:
            raise KeyErrorDiagnostic("KEY-BILL-CONGRESS-INVALID", "Congress must be positive", str(self.congress))
        norm_type = self.bill_type.lower()
        if norm_type not in VALID_BILL_TYPES:
            raise KeyErrorDiagnostic("KEY-BILL-TYPE-INVALID", f"Bill type must be one of {sorted(VALID_BILL_TYPES)}", self.bill_type)
        if self.bill_number < 1:
            raise KeyErrorDiagnostic("KEY-BILL-NUMBER-INVALID", "Bill number must be positive", str(self.bill_number))
        object.__setattr__(self, "bill_type", norm_type)

    @property
    def canonical_id(self) -> str:
        """Canonical format: `<congress>-<bill_type>-<bill_number>` (e.g. `119-hr-1`)."""
        return f"{self.congress}-{self.bill_type}-{self.bill_number}"

    @property
    def legacy_inverted_id(self) -> str:
        """Legacy inverted format: `<bill_type><bill_number>-<congress>` (e.g. `hr1-119`)."""
        return f"{self.bill_type}{self.bill_number}-{self.congress}"

    @property
    def uri(self) -> str:
        """Formal URI: `urn:congress:bill:<congress>-<bill_type>-<bill_number>`."""
        return f"{URI_PREFIX_BILL}{self.canonical_id}"

    @classmethod
    def parse(cls, raw: str) -> BillKey:
        """Parse either canonical (`119-hr-1`), inverted (`hr1-119`), or formal URI (`urn:congress:bill:119-hr-1`)."""
        cleaned = _strip_uri_prefix(raw, URI_PREFIX_BILL).lower()

        # Try canonical: ^(\d+)-([a-z]+)-(\d+)$
        canonical_match = re.match(r"^([0-9]+)-([a-z]+)-([0-9]+)$", cleaned)
        if canonical_match:
            cong, btype, bnum = canonical_match.groups()
            return cls(congress=int(cong), bill_type=btype, bill_number=int(bnum))

        # Try inverted: ^([a-z]+)(\d+)-(\d+)$
        inverted_match = re.match(r"^([a-z]+)([0-9]+)-([0-9]+)$", cleaned)
        if inverted_match:
            btype, bnum, cong = inverted_match.groups()
            return cls(congress=int(cong), bill_type=btype, bill_number=int(bnum))

        raise KeyErrorDiagnostic("KEY-BILL-FORMAT", "Unrecognized bill identifier format", raw)


@dataclass(frozen=True)
class RollCallKey:
    """Canonical roll-call vote key scoped by Congress, Chamber, Session, and Roll number.

    IMPORTANT: Roll call numbers restart at 1 in each legislative session (calendar year)
    in both chambers. Omitting the session creates collisions between session 1 and session 2
    (e.g. 119-house-1-99 vs 119-house-2-99).
    """
    congress: int
    chamber: Literal["house", "senate"]
    session: int
    roll_number: int

    def __post_init__(self):
        if self.congress < 1:
            raise KeyErrorDiagnostic("KEY-ROLL-CONGRESS-INVALID", "Congress must be positive", str(self.congress))
        norm_chamber = self.chamber.lower()
        if norm_chamber not in VALID_CHAMBERS:
            raise KeyErrorDiagnostic("KEY-ROLL-CHAMBER-INVALID", "Chamber must be 'house' or 'senate'", self.chamber)
        if self.session not in (1, 2):
            raise KeyErrorDiagnostic("KEY-ROLL-SESSION-INVALID", "Session must be 1 or 2", str(self.session))
        if self.roll_number < 1:
            raise KeyErrorDiagnostic("KEY-ROLL-NUMBER-INVALID", "Roll number must be positive", str(self.roll_number))
        object.__setattr__(self, "chamber", norm_chamber)

    @property
    def canonical_id(self) -> str:
        """Canonical format: `<congress>-<chamber>-<session>-<roll>` (e.g. `119-house-2-99`)."""
        return f"{self.congress}-{self.chamber}-{self.session}-{self.roll_number}"

    @property
    def uri(self) -> str:
        """Formal URI: `urn:congress:rollcall:<congress>-<chamber>-<session>-<roll>`."""
        return f"{URI_PREFIX_ROLL_CALL}{self.canonical_id}"

    @classmethod
    def parse(cls, raw: str) -> RollCallKey:
        cleaned = _strip_uri_prefix(raw, URI_PREFIX_ROLL_CALL).lower()
        parts = cleaned.split("-")
        if len(parts) != 4 or not parts[0].isdigit() or not parts[2].isdigit() or not parts[3].isdigit():
            raise KeyErrorDiagnostic("KEY-ROLL-FORMAT", "Roll-call key must match '<congress>-<chamber>-<session>-<roll>'", raw)
        cong = int(parts[0])
        chamber = parts[1]
        session = int(parts[2])
        roll = int(parts[3])
        return cls(congress=cong, chamber=chamber, session=session, roll_number=roll)  # type: ignore


@dataclass(frozen=True)
class BioguideKey:
    """Canonical Member of Congress Bioguide identifier (e.g. P000197).

    Scoped to unique individual persons across lifetime service across all Congresses and chambers.
    """
    bioguide_id: str

    def __post_init__(self):
        norm = _strip_uri_prefix(self.bioguide_id, URI_PREFIX_MEMBER).upper()
        if not re.match(r"^[A-Z][0-9]{6}$", norm):
            raise KeyErrorDiagnostic("KEY-BIOGUIDE-FORMAT", "Bioguide ID must be 1 uppercase letter followed by 6 digits", self.bioguide_id)
        object.__setattr__(self, "bioguide_id", norm)

    @property
    def canonical_id(self) -> str:
        return self.bioguide_id

    @property
    def uri(self) -> str:
        """Formal URI: `urn:congress:member:bioguide:<id>`."""
        return f"{URI_PREFIX_MEMBER}{self.canonical_id}"

    @classmethod
    def parse(cls, raw: str) -> BioguideKey:
        return cls(bioguide_id=raw)


@dataclass(frozen=True)
class GovInfoPackageKey:
    """Canonical GPO GovInfo publication package identifier (e.g. BILLS-119hr1ih)."""
    collection: str
    package_id: str

    def __post_init__(self):
        norm_coll = self.collection.strip().upper()
        norm_pkg = self.package_id.strip()
        full = f"{norm_coll}-{norm_pkg}"
        if not re.match(GOVINFO_PACKAGE_PATTERN, full):
            raise KeyErrorDiagnostic("KEY-GOVINFO-FORMAT", "GovInfo package ID must match '^[A-Z]{3,8}-[0-9]{3,4}[a-z0-9_.-]+$'", full)
        object.__setattr__(self, "collection", norm_coll)
        object.__setattr__(self, "package_id", norm_pkg)

    @property
    def canonical_id(self) -> str:
        return f"{self.collection}-{self.package_id}"

    @property
    def uri(self) -> str:
        """Formal URI: `urn:gpo:package:<collection>:<package_id>`."""
        return f"{URI_PREFIX_GPO_PACKAGE}{self.collection}:{self.package_id}"

    @classmethod
    def parse(cls, raw: str) -> GovInfoPackageKey:
        stripped = _strip_uri_prefix(raw, URI_PREFIX_GPO_PACKAGE)
        if stripped != raw.strip():
            parts = stripped.split(":", 1)
        else:
            parts = stripped.split("-", 1)
        if len(parts) != 2:
            raise KeyErrorDiagnostic("KEY-GOVINFO-PARTS", "GovInfo package key must contain a collection prefix and body separated by '-' or ':'", raw)
        return cls(collection=parts[0], package_id=parts[1])


@dataclass(frozen=True)
class FecCandidateKey:
    """Federal Election Commission candidate identifier (e.g. H6CA05025).

    Scoped by 2-year election cycle context and office sought (House, Senate, President).
    Multiple FEC candidate IDs can link to one Bioguide member across different offices or cycles.
    """
    candidate_id: str

    def __post_init__(self):
        norm = _strip_uri_prefix(self.candidate_id, URI_PREFIX_FEC_CANDIDATE).upper()
        if not re.match(FEC_CANDIDATE_PATTERN, norm):
            raise KeyErrorDiagnostic("KEY-FEC-CANDIDATE-FORMAT", "FEC Candidate ID must be [HSP] + 1 digit + 2 state/alphanumeric + 5 digits", self.candidate_id)
        object.__setattr__(self, "candidate_id", norm)

    @property
    def office(self) -> Literal["house", "senate", "president"]:
        prefix = self.candidate_id[0]
        if prefix == "H":
            return "house"
        if prefix == "S":
            return "senate"
        return "president"

    @property
    def canonical_id(self) -> str:
        return self.candidate_id

    @property
    def uri(self) -> str:
        """Formal URI: `urn:fec:candidate:<id>`."""
        return f"{URI_PREFIX_FEC_CANDIDATE}{self.canonical_id}"

    @classmethod
    def parse(cls, raw: str) -> FecCandidateKey:
        return cls(candidate_id=raw)


@dataclass(frozen=True)
class FecCommitteeKey:
    """Federal Election Commission committee identifier (e.g. C00123456)."""
    committee_id: str

    def __post_init__(self):
        norm = _strip_uri_prefix(self.committee_id, URI_PREFIX_FEC_COMMITTEE).upper()
        if not re.match(FEC_COMMITTEE_PATTERN, norm):
            raise KeyErrorDiagnostic("KEY-FEC-COMMITTEE-FORMAT", "FEC Committee ID must be 'C' followed by 8 digits", self.committee_id)
        object.__setattr__(self, "committee_id", norm)

    @property
    def canonical_id(self) -> str:
        return self.committee_id

    @property
    def uri(self) -> str:
        """Formal URI: `urn:fec:committee:<id>`."""
        return f"{URI_PREFIX_FEC_COMMITTEE}{self.canonical_id}"

    @classmethod
    def parse(cls, raw: str) -> FecCommitteeKey:
        return cls(committee_id=raw)


@dataclass(frozen=True)
class RegulatoryDocketKey:
    """Regulations.gov docket identifier (e.g. ACF-2026-0595)."""
    docket_id: str

    def __post_init__(self):
        norm = _strip_uri_prefix(self.docket_id, URI_PREFIX_SPICYGOV_DOCKET).upper()
        if not re.match(REGULATORY_DOCKET_PATTERN, norm):
            raise KeyErrorDiagnostic("KEY-DOCKET-FORMAT", "Regulatory docket ID must match agency-year-sequence", self.docket_id)
        object.__setattr__(self, "docket_id", norm)

    @property
    def canonical_id(self) -> str:
        return self.docket_id

    @property
    def uri(self) -> str:
        return f"{URI_PREFIX_SPICYGOV_DOCKET}{self.canonical_id}"

    @classmethod
    def parse(cls, raw: str) -> RegulatoryDocketKey:
        return cls(docket_id=raw)


@dataclass(frozen=True)
class RegulatoryDocumentKey:
    """Regulations.gov document identifier (e.g. ACF-2026-0595-0001)."""
    document_id: str

    def __post_init__(self):
        norm = _strip_uri_prefix(self.document_id, URI_PREFIX_SPICYGOV_DOCUMENT).upper()
        if not re.match(REGULATORY_DOCUMENT_PATTERN, norm):
            raise KeyErrorDiagnostic("KEY-REGULATORY-DOCUMENT-FORMAT", "Regulatory document ID must match docket-document sequence", self.document_id)
        object.__setattr__(self, "document_id", norm)

    @property
    def canonical_id(self) -> str:
        return self.document_id

    @property
    def docket_id(self) -> str:
        return self.document_id.rsplit("-", 1)[0]

    @property
    def uri(self) -> str:
        return f"{URI_PREFIX_SPICYGOV_DOCUMENT}{self.canonical_id}"

    @classmethod
    def parse(cls, raw: str) -> RegulatoryDocumentKey:
        return cls(document_id=raw)


@dataclass(frozen=True)
class RegulatoryCommentKey:
    """Regulations.gov public comment identifier (e.g. ACF-2026-0595-0002)."""
    comment_id: str

    def __post_init__(self):
        norm = _strip_uri_prefix(self.comment_id, URI_PREFIX_SPICYGOV_COMMENT).upper()
        if not re.match(REGULATORY_COMMENT_PATTERN, norm):
            raise KeyErrorDiagnostic("KEY-REGULATORY-COMMENT-FORMAT", "Regulatory comment ID must match docket-comment sequence", self.comment_id)
        object.__setattr__(self, "comment_id", norm)

    @property
    def canonical_id(self) -> str:
        return self.comment_id

    @property
    def docket_id(self) -> str:
        return self.comment_id.rsplit("-", 1)[0]

    @property
    def uri(self) -> str:
        return f"{URI_PREFIX_SPICYGOV_COMMENT}{self.canonical_id}"

    @classmethod
    def parse(cls, raw: str) -> RegulatoryCommentKey:
        return cls(comment_id=raw)


@dataclass(frozen=True)
class RegulatoryLegislativeBridgeKey:
    """Cross-product link bridging a regulatory docket/rule to an authorizing or related legislative bill."""
    docket_key: RegulatoryDocketKey
    bill_key: BillKey
    relationship_type: str = "statutory_authority"

    def __post_init__(self):
        if not isinstance(self.docket_key, RegulatoryDocketKey):
            object.__setattr__(self, "docket_key", RegulatoryDocketKey.parse(str(self.docket_key)))
        if not isinstance(self.bill_key, BillKey):
            object.__setattr__(self, "bill_key", BillKey.parse(str(self.bill_key)))
        norm_rel = self.relationship_type.strip().lower()
        if not norm_rel:
            raise KeyErrorDiagnostic("KEY-BRIDGE-RELATIONSHIP-INVALID", "Relationship type cannot be empty", self.relationship_type)
        object.__setattr__(self, "relationship_type", norm_rel)

    @property
    def canonical_id(self) -> str:
        """Canonical format: `<docket_id>:<bill_id>`."""
        return f"{self.docket_key.canonical_id}:{self.bill_key.canonical_id}"

    @property
    def uri(self) -> str:
        """Formal URI: `urn:ddk:bridge:reg-leg:<docket_id>:<bill_id>`."""
        return f"{URI_PREFIX_REGULATORY_LEGISLATIVE_BRIDGE}{self.canonical_id}"

    @classmethod
    def parse(cls, raw: str, relationship_type: str = "statutory_authority") -> RegulatoryLegislativeBridgeKey:
        cleaned = _strip_uri_prefix(raw, URI_PREFIX_REGULATORY_LEGISLATIVE_BRIDGE)
        if ":" not in cleaned:
            raise KeyErrorDiagnostic("KEY-BRIDGE-FORMAT", "Regulatory-legislative bridge key must match '<docket_id>:<bill_id>'", raw)
        docket_part, bill_part = cleaned.split(":", 1)
        docket_key = RegulatoryDocketKey.parse(docket_part)
        bill_key = BillKey.parse(bill_part)
        return cls(docket_key=docket_key, bill_key=bill_key, relationship_type=relationship_type)


# Standard ODCS Shared Property Definition Objects for Canonical Keys
CANONICAL_BILL_DEFINITION = {
    "logicalType": "string",
    "required": True,
    "logicalTypeOptions": {"pattern": CANONICAL_BILL_PATTERN},
    "description": "Canonical federal bill identifier formatted as <congress>-<bill_type>-<bill_number>.",
    "customProperties": [
        {"vendor": "ddk", "property": "concept", "value": CONCEPT_BILL_ID},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
        {"vendor": "ddk", "property": "exactMatch", "value": [WIKIDATA_BILL_ID]},
        {"vendor": "ddk", "property": "iriTemplate", "value": "https://congress.gov/bill/{value}"},
    ],
}

INVERTED_BILL_DEFINITION = {
    "logicalType": "string",
    "required": True,
    "logicalTypeOptions": {"pattern": INVERTED_BILL_PATTERN},
    "description": "Legacy inverted bill identifier formatted as <bill_type><bill_number>-<congress>.",
    "customProperties": [
        {"vendor": "ddk", "property": "concept", "value": "urn:ddk:legacy:concept:bill-id"},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
        {"vendor": "ddk", "property": "exactMatch", "value": [WIKIDATA_BILL_ID]},
        {"vendor": "ddk", "property": "iriTemplate", "value": "https://congress.gov/bill/{value}"},
    ],
}

ROLL_CALL_DEFINITION = {
    "logicalType": "string",
    "required": True,
    "logicalTypeOptions": {"pattern": ROLL_CALL_PATTERN},
    "description": "Floor roll-call vote identifier formatted as <congress>-<chamber>-<session>-<roll_number>.",
    "customProperties": [
        {"vendor": "ddk", "property": "concept", "value": CONCEPT_ROLL_CALL_ID},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
        {"vendor": "ddk", "property": "iriTemplate", "value": "https://clerk.house.gov/Votes/{value}"},
    ],
}

BIOGUIDE_DEFINITION = {
    "logicalType": "string",
    "required": True,
    "logicalTypeOptions": {"pattern": BIOGUIDE_PATTERN},
    "description": "Congressional Biographical Directory member identifier (1 letter + 6 digits).",
    "customProperties": [
        {"vendor": "ddk", "property": "concept", "value": CONCEPT_BIOGUIDE_ID},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
        {"vendor": "ddk", "property": "exactMatch", "value": [WIKIDATA_BIOGUIDE_ID]},
        {"vendor": "ddk", "property": "iriTemplate", "value": "https://bioguide.congress.gov/search/bio/{value}"},
    ],
}

GOVINFO_PACKAGE_DEFINITION = {
    "logicalType": "string",
    "required": True,
    "logicalTypeOptions": {"pattern": GOVINFO_PACKAGE_PATTERN},
    "description": "GPO GovInfo package release identifier formatted as <collection>-<package_id>.",
    "customProperties": [
        {"vendor": "ddk", "property": "concept", "value": CONCEPT_GOVINFO_PACKAGE_ID},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
        {"vendor": "ddk", "property": "iriTemplate", "value": "https://www.govinfo.gov/app/details/{value}"},
    ],
}

FEC_CANDIDATE_DEFINITION = {
    "logicalType": "string",
    "required": True,
    "logicalTypeOptions": {"pattern": FEC_CANDIDATE_PATTERN},
    "description": "Federal Election Commission candidate identifier formatted as [HSP][0-9][A-Z0-9]{2}[0-9]{5}.",
    "customProperties": [
        {"vendor": "ddk", "property": "concept", "value": CONCEPT_FEC_CANDIDATE_ID},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
        {"vendor": "ddk", "property": "iriTemplate", "value": "https://www.fec.gov/data/candidate/{value}"},
    ],
}

FEC_COMMITTEE_DEFINITION = {
    "logicalType": "string",
    "required": True,
    "logicalTypeOptions": {"pattern": FEC_COMMITTEE_PATTERN},
    "description": "Federal Election Commission committee identifier formatted as C followed by 8 digits.",
    "customProperties": [
        {"vendor": "ddk", "property": "concept", "value": CONCEPT_FEC_COMMITTEE_ID},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
        {"vendor": "ddk", "property": "iriTemplate", "value": "https://www.fec.gov/data/committee/{value}"},
    ],
}

REGULATORY_DOCKET_DEFINITION = {
    "logicalType": "string",
    "required": True,
    "logicalTypeOptions": {"pattern": REGULATORY_DOCKET_PATTERN},
    "description": "Regulations.gov docket identifier formatted as agency-year-sequence.",
    "customProperties": [
        {"vendor": "ddk", "property": "concept", "value": CONCEPT_REGULATORY_DOCKET_ID},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
        {"vendor": "ddk", "property": "iriTemplate", "value": "https://www.regulations.gov/docket/{value}"},
    ],
}

REGULATORY_DOCUMENT_DEFINITION = {
    "logicalType": "string",
    "required": True,
    "logicalTypeOptions": {"pattern": REGULATORY_DOCUMENT_PATTERN},
    "description": "Regulations.gov docket document identifier formatted as docket-sequence.",
    "customProperties": [
        {"vendor": "ddk", "property": "concept", "value": CONCEPT_REGULATORY_DOCUMENT_ID},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
        {"vendor": "ddk", "property": "iriTemplate", "value": "https://www.regulations.gov/document/{value}"},
    ],
}

REGULATORY_COMMENT_DEFINITION = {
    "logicalType": "string",
    "required": True,
    "logicalTypeOptions": {"pattern": REGULATORY_COMMENT_PATTERN},
    "description": "Regulations.gov public comment identifier formatted as docket-sequence.",
    "customProperties": [
        {"vendor": "ddk", "property": "concept", "value": CONCEPT_REGULATORY_COMMENT_ID},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
        {"vendor": "ddk", "property": "iriTemplate", "value": "https://www.regulations.gov/comment/{value}"},
    ],
}

REGULATORY_LEGISLATIVE_BRIDGE_DEFINITION = {
    "logicalType": "object",
    "required": True,
    "properties": [
        {
            "name": "docket_id",
            "logicalType": "string",
            "required": True,
            "logicalTypeOptions": {"pattern": REGULATORY_DOCKET_PATTERN},
            "description": "Regulations.gov docket identifier.",
            "customProperties": [
                {"vendor": "ddk", "property": "concept", "value": CONCEPT_REGULATORY_DOCKET_ID},
            ],
        },
        {
            "name": "bill_id",
            "logicalType": "string",
            "required": True,
            "logicalTypeOptions": {"pattern": CANONICAL_BILL_PATTERN},
            "description": "Canonical federal bill identifier.",
            "customProperties": [
                {"vendor": "ddk", "property": "concept", "value": CONCEPT_BILL_ID},
            ],
        },
        {
            "name": "relationship_type",
            "logicalType": "string",
            "required": True,
            "description": "Relationship type bridging regulatory docket to legislative measure (e.g. statutory_authority).",
        },
    ],
    "description": "Cross-product link bridging a regulatory docket to an authorizing or related legislative bill.",
    "customProperties": [
        {"vendor": "ddk", "property": "concept", "value": CONCEPT_REGULATORY_LEGISLATIVE_BRIDGE},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
    ],
}

