"""Verify optional `mcp` and `rdf` extras packaging and runtime degradation."""

from __future__ import annotations

from email.parser import Parser
from importlib.metadata import PackageNotFoundError
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile

import pytest

from ddk import catalog_output, cli
from ddk.catalog import assemble_catalog
from ddk.catalog_exports import dcat_document, dcat_resolves
from ddk.catalog_graph import graph_document
from ddk.catalog_mcp import CatalogMcpServer, create_mcp_server
from ddk.core import load_project
from ddk.documents import validate_document

ROOT = Path(__file__).resolve().parents[1]
COMMERCE_PROJECT = ROOT / "examples" / "commerce" / "project.ddk.json"


def _block_module(monkeypatch: pytest.MonkeyPatch, root_name: str) -> None:
    for name in list(sys.modules):
        if name == root_name or name.startswith(f"{root_name}."):
            monkeypatch.setitem(sys.modules, name, None)
    monkeypatch.setitem(sys.modules, root_name, None)


def test_built_wheel_moves_mcp_and_rdflib_to_optional_extras(tmp_path: Path) -> None:
    uv = shutil.which("uv")
    assert uv is not None, "uv binary required to verify wheel metadata"
    out_dir = tmp_path / "dist"
    subprocess.run(
        [uv, "build", "--wheel", "--out-dir", str(out_dir), str(ROOT)],
        check=True,
        capture_output=True,
        text=True,
    )
    wheels = list(out_dir.glob("data_design_kit-*.whl"))
    assert len(wheels) == 1
    with zipfile.ZipFile(wheels[0]) as zf:
        metadata_names = [n for n in zf.namelist() if n.endswith(".dist-info/METADATA")]
        assert len(metadata_names) == 1
        msg = Parser().parsestr(zf.read(metadata_names[0]).decode("utf-8"))
        assert not any("deploy/spicygov/federation.json" in name for name in zf.namelist())

    extras = set(msg.get_all("Provides-Extra") or ())
    assert {"mcp", "rdf", "federation", "s3", "all", "dev", "conformance"} <= extras

    requires = msg.get_all("Requires-Dist") or []
    base_reqs = {req.split(";")[0].split(">")[0].split("=")[0].strip() for req in requires if ";" not in req}
    assert base_reqs == {"jsonschema", "referencing", "blake3", "pyarrow"}

    extra_reqs: dict[str, set[str]] = {}
    for req in requires:
        if "extra ==" not in req:
            continue
        pkg = req.split(";")[0].split(">")[0].split("=")[0].strip()
        extra_name = req.split("extra ==")[1].strip().strip("\"'")
        extra_reqs.setdefault(extra_name, set()).add(pkg)

    assert extra_reqs["mcp"] == {"mcp"}
    assert extra_reqs["rdf"] == {"rdflib"}
    assert extra_reqs["federation"] == {"duckdb"}
    assert extra_reqs["s3"] == {"boto3"}
    assert extra_reqs["all"] == {"mcp", "rdflib", "duckdb", "boto3"}
    assert {"pytest", "mcp", "rdflib"} <= extra_reqs["dev"]
    assert {"pytest", "duckdb", "sqlglot", "mcp", "rdflib"} <= extra_reqs["conformance"]


def test_missing_rdflib_raises_actionable_import_error_and_preserves_base_catalog(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _block_module(monkeypatch, "rdflib")

    base_out = tmp_path / "base-catalog"
    base_result = assemble_catalog(COMMERCE_PROJECT, output=base_out)
    assert base_result.report["decision"] == "passed"
    assert (base_out / "catalog.ddk.json").is_file()
    assert (base_out / "catalog.lock.json").is_file()
    assert "catalog.dcat" not in base_result.report["coverage"]["availableCapabilities"]
    assert "catalog.graph" not in base_result.report["coverage"]["availableCapabilities"]

    rml_result = assemble_catalog(COMMERCE_PROJECT, exports=("rml",))
    assert rml_result.report["decision"] == "passed"

    with pytest.raises(ImportError, match=r"data-design-kit\[rdf\]"):
        dcat_document(base_result.catalog)
    with pytest.raises(ImportError, match=r"data-design-kit\[rdf\]"):
        dcat_resolves(None, base_result.catalog)
    with pytest.raises(ImportError, match=r"data-design-kit\[rdf\]"):
        graph_document(base_result.catalog)

    for export_name, profile in (("dcat", "catalog.dcat"), ("graph", "catalog.graph")):
        res = assemble_catalog(COMMERCE_PROJECT, exports=(export_name,))
        assert res.report["decision"] == "incomplete"
        assert profile in res.report["coverage"]["missingCapabilities"]
        assert profile not in res.report["coverage"]["availableCapabilities"]
        checks = [c for c in res.report["checks"] if c["group"] == profile]
        assert len(checks) == 1
        assert checks[0]["status"] == "not_run"
        assert checks[0]["diagnostics"][0]["code"] == "ADAPTER-CAPABILITY-MISSING"
        assert "data-design-kit[rdf]" in checks[0]["diagnostics"][0]["message"]


def test_catalog_output_lock_handles_missing_rdflib_distribution_metadata(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    inventory = load_project(COMMERCE_PROJECT)
    assembled = assemble_catalog(COMMERCE_PROJECT)
    assert assembled.report["decision"] == "passed"

    def missing_rdflib(name: str) -> str:
        if name == "rdflib":
            raise PackageNotFoundError(name)
        raise AssertionError(f"unexpected version lookup: {name}")

    monkeypatch.setattr(catalog_output, "version", missing_rdflib)
    lock = catalog_output._lock(
        inventory,
        assembled.catalog,
        ["catalog.dcat", "catalog.graph"],
        None,
        [{"path": "catalog.ddk.json", "sha256": "0" * 64, "role": "catalog"}],
    )
    assert "rdflib" not in lock["tools"]
    assert not validate_document(lock, "lock")


def test_missing_mcp_raises_actionable_import_error_while_jsonl_dispatcher_works(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cat_dir = tmp_path / "catalog"
    assembled = assemble_catalog(COMMERCE_PROJECT, output=cat_dir)
    assert assembled.report["decision"] == "passed"

    _block_module(monkeypatch, "mcp")

    with pytest.raises(ImportError, match=r"data-design-kit\[mcp\]"):
        create_mcp_server(cat_dir)

    with pytest.raises(ImportError, match=r"data-design-kit\[mcp\]"):
        cli.main(["mcp", str(cat_dir)])

    srv = CatalogMcpServer(cat_dir)
    init = srv.handle_rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize"})
    assert init["result"]["serverInfo"]["name"] == "ddk-catalog-mcp"

    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}) + "\n"))
    buf = io.StringIO()
    monkeypatch.setattr(sys, "stdout", buf)
    assert cli.main(["mcp", str(cat_dir), "--jsonl"]) == 0
    reply = json.loads(buf.getvalue().strip())
    assert reply["id"] == 2
    assert reply["result"]["tools"]
