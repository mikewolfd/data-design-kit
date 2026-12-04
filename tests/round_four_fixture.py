"""One publisher-produced catalog and native wire fixture for both runtimes."""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from ddk.catalog_access import CatalogError
from ddk.catalog_mcp import CatalogMcpServer
from ddk.catalog_output import POLICY_LISTS, TYPE_DETAIL_GRANTS, public_view
from ddk.documents import validate_document


ASSEMBLY = "urn:ddk:catalog:assembly"
SOURCE_MAP = "urn:ddk:search:source-map"
FIXTURE = Path(__file__).resolve().parents[1] / "viewer/fixtures/watershed"
ID = "archive_:12:private-station"
WIRE_REVISION = "f" * 64
SOURCE_URL = "https://documents.example/private-copy.pdf"


def wire_metadata(overrides=None):
    overrides = overrides or {}
    return {
        "configVersion": "a" * 64,
        "filterFields": [],
        "dateFields": [],
        **overrides,
        "preparedFields": {
            "key": "member_key", "title": None, "url": None, "text": ["body"],
            "identifiers": None, "date_default": None,
            **overrides.get("preparedFields", {}),
        },
    }


def native_hit(*, pdf_url=SOURCE_URL):
    page = lambda number: "/page?" + urlencode({
        "id": ID, "field": "note", "page": number, "configVersion": WIRE_REVISION,
    })
    return {
        "id": ID,
        "record": "/v1/record?" + urlencode({"id": ID}),
        "source_id": "archive_",
        "score": 4.25,
        "member_key": "12:private-station",
        "source_url": SOURCE_URL,
        "url": SOURCE_URL,
        "listed_on": "https://documents.example/private-listing",
        "page_url": page(2),
        "passage_url": "/passage?" + urlencode({
            "id": ID, "field": "note", "start": 20, "end": 31, "configVersion": WIRE_REVISION,
        }),
        "snippet": {
            "text": "Public note", "field": "note", "spans": [{"start": 0, "end": 6}],
            "page": 2, "page_end": 3, "page_url": page(2), "page_end_url": page(3),
            "url": pdf_url + "#page=2",
            "internal_record_id": ID,
        },
    }


def public_catalog(*, grant=True, grant_key=False, grant_url=False, grant_meta=False, physical_key=False, parquet=None):
    local = json.loads((FIXTURE / "catalog.ddk.json").read_bytes())
    local["audience"] = "local"
    local.pop("currentSelection")
    local["versions"] = local["versions"][:1]
    local["representations"] = local["representations"][:1]
    local["releases"] = local["selections"] = []
    local["representations"][0].update({
        "mediaType": "application/vnd.apache.parquet",
        "location": "https://objects.example/data/test.parquet",
    })
    if parquet is not None:
        from ddk.catalog_metadata import FILE_SCHEME

        native_ref = {
            "location": parquet.as_uri(), "sha256": sha256(parquet.read_bytes()).hexdigest(),
            "byteSize": parquet.stat().st_size,
        }
        local["versions"][0]["reference"] = {
            "scheme": FILE_SCHEME, "authority": local["project"]["id"], "value": native_ref,
        }
        local["representations"][0].update(location=native_ref["location"], byteSize=native_ref["byteSize"])
    definition = local["extensions"][ASSEMBLY]["datasetDefinitions"]["observations"]
    for position, name in enumerate(("id", "station_code"), start=1):
        field = next(field for field in definition["properties"] if field["name"] == name)
        field.update(primaryKey=True, primaryKeyPosition=position)
    if physical_key:
        definition["properties"].append({"name": "member_key", "logicalType": "string"})
    definition["properties"].append({"name": "source_url", "logicalType": "string"})
    definition["properties"].append({
        "name": "meta", "logicalType": "object",
        "properties": [
            {"name": "public_note", "logicalType": "string"},
            {"name": "secret_ssn", "logicalType": "string"},
        ],
    })
    paths = [[{"field": "id"}], [{"field": "note"}]]
    if grant_key:
        paths.append([{"field": "station_code"}])
    if grant_url:
        paths.append([{"field": "source_url"}])
    if grant_meta:
        paths = [[{"field": "meta"}], [{"field": "meta"}, {"field": "public_note"}]]
    identity = local["identities"][0]
    identity["fields"].append({
        "path": [{"field": "station_code"}], "virtual": False, "physicalType": "string",
    })
    concept = "urn:test:concept:catalog-field"
    local["concepts"] = [{
        "definition": "catalog-field", "concept": concept, "conceptKind": "attribute",
        "fields": [{"dataset": "observations", "path": [{"field": "note"}]}],
    }]
    dataset = local["datasets"][0]
    version = local["versions"][0]
    representation = local["representations"][0]
    policy = {name: frozenset() for name in POLICY_LISTS}
    policy.update({name: {} for name in TYPE_DETAIL_GRANTS})
    policy.update({
        "record": {"uri": "urn:test:policy"},
        "identifiers": {local["id"], local["project"]["id"], local["products"][0]["id"],
                        dataset["id"], dataset["definition"]["contractId"],
                        version["id"], representation["id"], concept},
        "nativeReferences": {version["id"]},
        "aliases": {"observations", "stations", "product", "catalog-field"},
        "locations": {representation["location"]},
        "descriptions": False,
        "projectExtensions": [],
        "definitionFields": {dataset["id"]: paths} if grant else {},
    })
    catalog, _ = public_view(local, policy, ASSEMBLY)
    assert not validate_document(catalog, "catalog")
    return catalog


def write_catalog(directory, catalog, *, permitted_roots=()):
    directory.mkdir(parents=True, exist_ok=True)
    catalog = deepcopy(catalog)
    report = json.loads((FIXTURE / "catalog.report.json").read_bytes())
    report.update(decision="passed", checks=[])
    report_bytes = json.dumps(report).encode()
    catalog["files"] = [{"path": "catalog.report.json", "sha256": sha256(report_bytes).hexdigest(), "role": "report"}]
    catalog_bytes = json.dumps(catalog).encode()
    lock = json.loads((FIXTURE / "catalog.lock.json").read_bytes())
    lock["extensions"]["urn:ddk:catalog:output-set"] = [
        {"path": "catalog.ddk.json", "sha256": sha256(catalog_bytes).hexdigest(), "role": "catalog"},
        *catalog["files"],
    ]
    for name, data in (
        ("catalog.ddk.json", catalog_bytes), ("catalog.report.json", report_bytes),
        ("catalog.lock.json", json.dumps(lock).encode()),
    ):
        (directory / name).write_bytes(data)
    return CatalogMcpServer(directory, audience="public", permitted_roots=permitted_roots)


def ontology_catalog(*, grant):
    catalog = public_catalog()
    # Multiple registrations and an unresolved declaration can name the same stack.
    catalog["imports"] = {"copy": {"id": catalog["id"], "audience": "public", "lockSha256": "f" * 64}}
    catalog["concepts"][0]["fields"].append({
        "catalog": "copy", "dataset": "observations", "path": [{"field": "note"}],
    })
    if not grant:
        del catalog["extensions"][ASSEMBLY]["disclosedDefinitionPaths"]
    return catalog


def ontology_budget_fixture(delta):
    catalog = ontology_catalog(grant=True)
    # The long canonical ID is referenced twice during aggregation. The input
    # inventory stays below its separate cap on both sides of this boundary.
    catalog["id"] = "urn:test:catalog:budget-" + "x" * 8192
    concept = catalog["concepts"][0]
    concept["description"] = ""
    peer = catalog["imports"]["copy"]
    path = [{"field": "note"}]
    work_objects = [
        [catalog["id"], "copy", peer["id"], "public", peer["lockSha256"], False],
        [catalog["id"], "observations", path, True, None],
        [peer["id"], "observations", path, False, peer["lockSha256"]],
        {key: value for key, value in concept.items() if key != "fields"},
    ]
    base_bytes = sum(len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode()) + 1
                     for obj in work_objects)
    padding = 4 * 1024 * 1024 - base_bytes + delta
    return catalog, padding


def ontology_numeric_input_fixture(delta):
    catalog = ontology_catalog(grant=True)
    catalog.pop("imports")
    concept = catalog["concepts"][0]
    concept["fields"] = concept["fields"][:1]
    concept["description"] = ""
    catalog["datasets"][0]["series"] = {"id": "urn:test:series:large-editions", "edition": 9007199254740993}
    paths = catalog["extensions"][ASSEMBLY]["disclosedDefinitionPaths"]
    charged = [
        {key: value for key, value in concept.items() if key != "fields"},
        *concept["fields"], *catalog["datasets"], *catalog["recipes"],
        *(item for alias, grants in paths.items() for item in (alias, *grants)),
    ]
    base_bytes = sum(len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode()) + 1
                     for obj in charged)
    return catalog, 4 * 1024 * 1024 - base_bytes + delta


def ontology_budget_outcome(catalog, directory, *, stage="aggregation"):
    try:
        server = write_catalog(directory, catalog)
        result = server.call_tool("catalog_ontology", {"concept": "no-matching-concept"})
        assert result["concepts"] == []
        return result["status"]
    except CatalogError as error:
        assert stage in str(error)
        return error.code


if __name__ == "__main__":
    fixtures = {}
    for grant in (True, False):
        catalog = ontology_catalog(grant=grant)
        with TemporaryDirectory() as directory:
            server = write_catalog(Path(directory), catalog)
            fixtures[str(grant).lower()] = {"catalog": catalog, "python": server.call_tool("catalog_ontology", {})}
    boundary = []
    for delta in (-1, 1):
        catalog, padding = ontology_budget_fixture(delta)
        heavy = deepcopy(catalog)
        heavy["concepts"][0]["description"] = "é" * (padding // 2) + "x" * (padding % 2)
        with TemporaryDirectory() as directory:
            boundary.append({"catalog": catalog, "padding": padding,
                             "python": ontology_budget_outcome(heavy, Path(directory))})
    numeric_boundary = []
    for delta in (-1, 1):
        catalog, padding = ontology_numeric_input_fixture(delta)
        heavy = deepcopy(catalog)
        heavy["concepts"][0]["description"] = "é" * (padding // 2) + "x" * (padding % 2)
        with TemporaryDirectory() as directory:
            numeric_boundary.append({"catalogText": json.dumps(catalog), "padding": padding,
                                     "python": ontology_budget_outcome(heavy, Path(directory), stage="inputs")})
    print(json.dumps({
        "partial": public_catalog(), "zero": public_catalog(grant=False),
        "keyOnly": public_catalog(grant_key=True), "urlOnly": public_catalog(grant_url=True),
        "full": public_catalog(grant_key=True, grant_url=True), "nested": public_catalog(grant_meta=True),
        "hit": native_hit(), "sidecarHit": native_hit(pdf_url="https://documents.example/sidecar.pdf"),
        "ontology": fixtures,
        "ontologyBudget": boundary, "ontologyNumericInputBudget": numeric_boundary,
        "strippedKey": public_catalog(grant_key=True, physical_key=True),
    }, ensure_ascii=False))
