---
id: ddk-sqes
status: closed
deps: []
links: [ddk-nx4s, ddk-27mc, ddk-er7g]
created: 2026-12-20T21:43:22Z
type: bug
priority: 2
assignee: mikewolfd
tags: [publication, r2, safety]
---
# Guard RemoteDestination and cloudflare_r2_destination against unprefixed release_prefix and pointer_key escapes

Publishing a catalog to a prefixed R2/S3 bucket currently defaults RemoteDestination.release_prefix to 'releases' and pointer_key to 'current.json' even when owned_prefix points to a bucket subpath (e.g., s3://bucket/ddk-catalogs/eavs-clc). During the Wave 3 live cutover this wrote 134 stray objects into bucket-root releases/ before the CAS pointer check failed.

User Outcome: Publishing any catalog into a prefixed R2 bucket can no longer accidentally spray stray release files at the bucket root before CAS validation runs.

Exact Seam: src/ddk/publication.py:RemoteDestination.__post_init__ and cloudflare_r2_destination (lines 359-426). Default release_prefix and pointer_key in cloudflare_r2_destination(prefix=pfx) to f'{pfx}/releases' and f'{pfx}/current.json' when not explicitly overridden, and validate in RemoteDestination.__post_init__ that both resolved keys stay strictly inside the bucket subpath of owned_prefix (failing closed with ValueError before any S3/R2 write).

Cross-Catalog Scope & Exclusions: Applies automatically to every DDK publisher using RemoteDestination or cloudflare_r2_destination (eavs-clc, spicy-regs, spicycongress, spicyentities, and federation publishers). Preserve root-owned buckets (owned_prefix='s3://<bucket>' or 's3://<bucket>/') where 'releases' and 'current.json' remain valid in-prefix, and preserve explicit custom paths that stay within owned_prefix.

## Acceptance Criteria

1. cloudflare_r2_destination(account_id, bucket, 'ddk-catalogs/eavs-clc') defaults to release_prefix='ddk-catalogs/eavs-clc/releases' and pointer_key='ddk-catalogs/eavs-clc/current.json'.
2. RemoteDestination(owned_prefix='s3://bkt/sub', release_prefix='releases', pointer_key='current.json') and sibling-prefix/traversal escapes ('sub2/releases', 'sub/../releases') raise ValueError in __post_init__ before any network I/O.
3. Root-owned buckets and valid in-prefix custom release_prefix/pointer_key overrides continue passing existing publication tests cleanly.


## Notes

**2026-12-20T22:19:40Z**

Shipped in PR #31 (mikewolfd/data-design-kit#31): cloudflare_r2_destination() and ddk publish-external default to <subpath>/releases and <subpath>/current.json under prefixed owned_prefix URIs; _safe_rel_path rejects single-dot '.'; _owned_prefix_subpath rejects ?, #, control/whitespace, and invalid buckets; RemoteDestination (provider=cloudflare-r2) and all storage-backed build/dry_run/publish paths fail closed with ValueError before any storage I/O while preserving DocSpec relative owned_prefix semantics and root-owned buckets. Verified via 286 Python tests and blind review APPROVE.
