"""Default test environment bindings for local native runners and tool environments."""

import os
from pathlib import Path

_NATIVE = Path("/Users/mikewolfd/Work/artifacts/docspec-runtime/darwin-arm64/b3a5d49dc951f4cb2826df10f5bd5eeff5c3f7526f553858ffcd6be09ed09a47/docspec")
_SQL_ONLY = Path("/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/runtime/docspec-ddk-final-sql-only")
_ENV_PYTHON = Path("/Users/mikewolfd/Work/artifacts/ddk-zero-skip-20261113T183211Z/env/bin/python")
_MORPH_KGC = Path("/Users/mikewolfd/Work/artifacts/ddk-knowledge-graph-20261109/envs/morph-kgc/bin/python")
_DEV_SOURCE = Path("/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/core/upstream-dev")
_DEV_ARCHIVE = Path("/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/core/datacontract-cli-34b12923.tar.gz")

_DEFAULTS = {
    "DDK_DOCSPEC_BINARY": str(_NATIVE),
    "DDK_DOCSPEC_BIN": str(_NATIVE),
    "DDK_STREAM_NATIVE_BINARY": str(_NATIVE),
    "DDK_DOCSPEC_SOURCE_COMMIT": "98a2d54077390a70703af0277a9ac2df9ce14cef",
    "DDK_DOCSPEC_SQL_ONLY_BINARY": str(_SQL_ONLY),
    "DDK_NATIVE_PYTHON": str(_ENV_PYTHON),
    "DDK_MORPH_KGC_PYTHON": str(_MORPH_KGC),
    "DDK_ODCS_DEV_SOURCE": str(_DEV_SOURCE),
    "DDK_ODCS_DEV_ARCHIVE": str(_DEV_ARCHIVE),
}

for key, val in _DEFAULTS.items():
    if key not in os.environ and (not "/" in val or Path(val).exists()):
        os.environ[key] = val
