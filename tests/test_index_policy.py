"""Search opt-ins must preserve public-column restrictions at the packer boundary."""

from hashlib import sha256
from pathlib import Path

import pytest

from ddk import row_search
from ddk.documents import CodedError
from ddk.index_policy import IndexRoutingPolicy
from test_index_ports_and_policy import _FakeV2Engine, _MemoryFiles, _parquet


def test_extra_search_tables_and_grouping_require_public_columns(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    names = ("main", "labels", "variants", "unrequested")
    catalog = {
        "id": "urn:sample", "datasets": [{"alias": name, "id": "urn:" + name} for name in names],
        "identities": [{"dataset": name, "kind": "key", "scope": "dataset_version",
                        "fields": [{"path": [{"field": "id"}]}]} for name in names],
    }
    data = _parquet(id=[1, 2], label=["one", "two"], edition=["A", "A"])
    tables = {("sample", name): (
        {"alias": name, "location": name, "sha256": sha256(data).hexdigest(), "byteSize": len(data),
         "catalogSha256": "a" * 64, "binding": {"datasetId": "urn:" + name, "versionId": "v1"}},
        dict.fromkeys(["id", "label", "edition"])) for name in names}
    monkeypatch.setattr(row_search, "_catalog_index", lambda *_: (
        {"sample": catalog}, {"sample": {"catalogSha256": "a" * 64}}, tables))
    spec = {"dataset": "main", "title": "label", "text": [], "group_by": "edition"}
    profile = {"catalogs": {"sample": {}}, "rowSearch": [
        {"catalog": "sample", "url": "https://index.example/sample", "tables": [spec]}]}
    engine = _FakeV2Engine()

    def build():
        return row_search.build_catalog_indexes(
            profile, {"sample": tmp_path}, "sample", tmp_path, search_packer=engine,
            files=_MemoryFiles(dict.fromkeys(names, data)), include_alias_tables=["labels"],
            policy=IndexRoutingPolicy(explicit_planes={"urn:variants": ("search_bundle",)}))

    build()
    assert [s.dataset for s, _ in engine.search_calls] == ["main", "labels", "variants"]
    assert engine.search_calls[0][0].group_by == "edition"
    assert [r.group_key for r in engine.search_calls[0][1]] == ["A", "A"]
    spec["group_by"] = "private"
    with pytest.raises(CodedError) as err:
        build()
    assert err.value.code == "CATALOG-ROW-SEARCH"
