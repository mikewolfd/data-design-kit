---
id: ddk-er7g
status: closed
deps: []
links: [ddk-sqes, ddk-nx4s]
created: 2026-12-20T23:11:36Z
type: bug
priority: 2
assignee: mikewolfd
tags: [publication, security, validation, storage]
---
# Harden sibling Python storage-key, HTTP URL, PurePosixPath, and raw destination validators

User Outcome: Invalid object keys, ASCII control characters, empty URL query/fragment suffixes, and single-dot relative paths fail closed consistently with CatalogError/ValueError across all DDK storage adapters and URL helpers instead of causing parser differentials, malformed R2 URLs, or unhandled IsADirectoryError crashes.

Context: PR #31 (a50b7d7, ddk-sqes) hardened _safe_rel_path and _owned_prefix_subpath in src/ddk/publication.py, while sibling Python validators retain reproduced parser edge gaps:
- src/ddk/platform.py: CloudflareR2StorageAdapter._url_for accepts '.', './foo', 'a//b', 'a\\b', 'a\nb' and __init__ accepts '?query' in public_base_url; R2S3StorageAdapter._clean_key accepts 'a\nb'/'a?b' and endpoint_url accepts '?query'; LocalFilesystemStorageAdapter._resolve accepts '.', '', 'a/../b' and put_bytes('.') raises unhandled IsADirectoryError.
- src/ddk/publication.py (_validate_external_http_url), src/ddk/catalog_access.py (_validate_remote_parquet_url), src/ddk/federation.py (_https), and src/ddk/federation_publish.py (_key) accept empty '?', empty '#', and urlsplit-stripped '\r'/'\n'/'\t' (causing silent parser differentials).
- src/ddk/catalog_access.py:1631 and src/ddk/catalog_delivery.py:45 lack bool(rel.parts) so PurePosixPath('.') passes.
- src/ddk/adapters/docspec_publication.py:307-326 (validate_remote_destination_config) accepts raw dicts with unsafe owned_prefix/release_prefix/pointer_key values.

Target Seams & Scope:
- Part A (Storage adapters): Consolidate one shared _validate_storage_key(key) across CloudflareR2StorageAdapter, R2S3StorageAdapter, and LocalFilesystemStorageAdapter in src/ddk/platform.py, plus ?/#/control-char/userinfo guards on public_base_url and endpoint_url. Applies across all DDK publishers and readers.
- Part B (URL, relative-path & raw destination validators): Reject ASCII control/whitespace (<= 0x20, 0x7F), raw '#', and raw '?' (when not allow_query) before urlsplit in publication.py, catalog_access.py, federation.py, and federation_publish.py; require bool(rel.parts) on PurePosixPath guards in catalog_access.py and catalog_delivery.py; tighten validate_remote_destination_config while preserving DocSpec relative owned_prefix semantics.

## Acceptance Criteria

Part A: unit tests prove CloudflareR2StorageAdapter, R2S3StorageAdapter, and LocalFilesystemStorageAdapter reject '.', './x', '', 'a//b', 'a/../b', backslashes, control chars, and query/fragment suffixes in base URLs with CatalogError (zero unhandled IsADirectoryError).
Part B: unit tests prove _validate_external_http_url, _validate_remote_parquet_url, federation._https, federation_publish._key, PurePosixPath relative-path guards, and validate_remote_destination_config fail closed on empty ?/#, \r/\n/\t, and single-dot '.' while all existing publication, federation, and DocSpec tests stay green.


## Notes

**2026-12-20T23:39:50Z**

Shipped in PR #33 (mikewolfd/data-design-kit#33). Consolidated _validate_storage_key and _validate_storage_base_url across CloudflareR2StorageAdapter, R2S3StorageAdapter, and LocalFilesystemStorageAdapter in src/ddk/platform.py; hardened _validate_external_http_url, _validate_remote_parquet_url, federation._https, federation_publish._key, PurePosixPath guards in catalog_access.py and catalog_delivery.py, and validate_remote_destination_config in docspec_publication.py while preserving DocSpec relative owned_prefix semantics. Verified via 453 Python tests and blind review APPROVE.
