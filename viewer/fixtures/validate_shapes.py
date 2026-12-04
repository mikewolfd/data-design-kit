"""Verify the synthetic Viewer fixtures against this checkout's schemas."""
from hashlib import sha256
import json
from pathlib import Path

from jsonschema import Draft202012Validator
from referencing import Registry, Resource

ROOT = Path(__file__).resolve().parent
SCHEMAS = ROOT.parents[1] / "schemas/0.1"
registry = Registry()
schemas = {}
schema_pins = {}
for path in sorted(SCHEMAS.glob("*.schema.json")):
    original = path.read_bytes()
    schema = json.loads(original)
    registry = registry.with_resource(schema["$id"], Resource.from_contents(schema))
    schemas[path.name] = schema
    schema_pins[path.name] = sha256(original).hexdigest()

results = []
for root in (ROOT / "watershed", ROOT / "grants"):
    for name, kind in (("catalog.ddk.json", "catalog"), ("catalog.report.json", "report"), ("catalog.lock.json", "lock")):
        path = root / name
        data = path.read_bytes()
        document = json.loads(data)
        validator = Draft202012Validator(schemas[kind + ".schema.json"], registry=registry)
        errors = [(list(error.path), error.message) for error in validator.iter_errors(document)]
        if errors:
            raise ValueError(f"{path}: {errors}")
        if kind == "lock":
            for entry in (*document["files"], *document["extensions"]["urn:ddk:catalog:output-set"]):
                if sha256((root / entry["path"]).read_bytes()).hexdigest() != entry["sha256"]:
                    raise ValueError(f"{root / entry['path']}: fixture inventory digest mismatch")
        results.append({"path": str(path.relative_to(ROOT.parent)), "sha256": sha256(data).hexdigest(), "shapeErrors": 0})

report = {
    "scope": "Document shape and fixture inventory verification against current repository schemas. The fixtures are synthetic.",
    "schemaSha256": schema_pins,
    "results": results,
}
(ROOT / "validation.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
print(f"{len(results)} document shapes and both locked inventories passed.")
