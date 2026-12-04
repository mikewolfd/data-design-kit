"""Compare the retained earlier watershed fixture with the current snapshot."""
from hashlib import sha256
import inspect
import json
from pathlib import Path
from subprocess import check_output

from ddk.catalog_impact import compare_catalogs

ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT.parent
DEST = ROOT / "fixtures/impact"


def encoded(value):
    return (json.dumps(value, indent=2, ensure_ascii=False) + "\n").encode()


def git(*args):
    return check_output(["git", "-C", str(REPO), *args])


source_revision = git("rev-parse", "HEAD").decode().strip()
source = Path(inspect.getfile(compare_catalogs)).resolve()
if source.read_bytes() != git("show", f"{source_revision}:src/ddk/catalog_impact.py"):
    raise ValueError("Run with the repository implementation of compare_catalogs at the recorded source revision.")

base_bytes = (DEST / "base.catalog.ddk.json").read_bytes()
base = json.loads(base_bytes)
base_definitions = (DEST / "base.definitions.json").read_bytes()
if any(dataset["definition"]["source"]["sha256"] != sha256(base_definitions).hexdigest()
       for dataset in base["datasets"]):
    raise ValueError("The retained baseline and its definitions must have matching digests.")
candidate_bytes = (ROOT / "fixtures/watershed/catalog.ddk.json").read_bytes()
report = compare_catalogs(base, json.loads(candidate_bytes))
report_bytes = encoded(report)
(DEST / "impact.report.json").write_bytes(report_bytes)

receipt = {
    "format": "ddk-viewer-impact-binding/1",
    "mode": "fixture",
    "scope": "Definition metadata changes between an explicitly authored prior snapshot and the current watershed fixture. No native data execution.",
    "owner": "ddk.catalog_impact.compare_catalogs",
    "ddkSource": source_revision,
    "baseCatalogSha256": sha256(base_bytes).hexdigest(),
    "candidateCatalogSha256": sha256(candidate_bytes).hexdigest(),
    "reportSha256": sha256(report_bytes).hexdigest(),
}
receipt_bytes = encoded(receipt)
(DEST / "binding.json").write_bytes(receipt_bytes)
pin = [{"catalogId": "watershed", "directory": "fixtures/impact", "bindingSha256": sha256(receipt_bytes).hexdigest()}]
(ROOT / "src/server/impact-pin.ts").write_text(
    "export const impactPins = " + json.dumps(pin, indent=2) + " as const;\n",
    encoding="utf-8",
)
print(json.dumps({"decision": report.get("decision"), "binding": receipt}, indent=2))
