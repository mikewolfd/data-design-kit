---
id: ddk-ccmp
status: closed
deps: []
links: [ddk-xf2t, ddk-xvb7, ddk-7j8q, ddk-4wct, ddk-27mc, ddk-wpvl]
created: 2026-12-20T00:14:30Z
type: bug
priority: 2
assignee: mikewolfd
tags: [federation, publication]
---
# Let the federation refresh learn about a new catalog without a new DDK wheel

Adding Data & Democracy to the federation on 2026-12-19 broke the next scheduled refresh in spicy-regs (Removed or redirected registration eavs-clc), because the refresh reads its catalog list from the DDK wheel vendored there. It stays broken until someone rebuilds and vendors the wheel (spicy-regs #478). The same will happen for the next catalog added or removed.

## Design

Find why the profile ships inside the wheel before changing it: it is also the reviewed list of allowed publishers. Options: read the reviewed profile from a pinned published location; or have the check that adds a catalog also open the spicy-regs update. Keep the refusal of removed or redirected catalogs.

## Acceptance Criteria

Adding a catalog to the reviewed profile reaches the scheduled refresh with no manual wheel update, or fails before the live federation changes. A removed or redirected registration is still refused.


## Notes

**2026-12-20T18:33:43Z**

Greenfield note: no external consumers rely on wheel-bundled federation profiles; decouple federation.json cleanly from the vendored DDK wheel now before adding more catalogs.

**2026-12-20T21:43:22Z**

Phase 3b /steal addition (2026-12-20): When decoupling federation.json from the vendored DDK wheel, add an end-to-end contract test feeding real ddk.federation.build_federation() output keys (including ontology-index.json and ontology-concepts-NNN.json slices) through the publisher storage adapter's write-scoping guard—or migrate spicy-regs Boto3BridgeStorageAdapter onto ddk.platform.R2S3StorageAdapter with a prefix fence—so future DDK immutable object additions cannot silently break scheduled refreshes (caught during spicy-regs PR #482, 25044cae4).

**2026-12-20T21:49:12Z**

Reinforced by data-design-kit#30 (a52a62e): updating eavs-clc to release 97e04900 required another manual deploy/spicygov/federation.json pin-sync PR; decoupling catalog discovery/pinning eliminates this recurring round-trip.

**2026-12-21T00:56:35Z**

Shipped end-to-end across data-design-kit PR #34 (a89071e), DDK 0.3.3 release PR #36 (d0c5c09), spicy-regs PR #488 (fork/main), and live SpicyGov federation publish 9a06c49f35a7338c0b41361ed0db84e9685c65c139b4173bef05f9d06fb7c399. build_federation() now emits content-addressed objects/<sha256>/profile.json (live pin 5452a432cf0b746f..., 12,321 bytes); load_published_profile/refresh_published_federation bind predecessor state atomically (zero TOCTOU), validate parquetOrigins/allowed_origins, and refuse removed or redirected registrations; spicy_regs.ddk_federation uses refresh_published_federation and Boto3BridgeStorageAdapter delegates to ddk.federation.is_federation_asset_key with an end-to-end build_federation() output-key contract test. Live follow-up refresh_published_federation with fallback_profile=None verified status=unchanged with 0 Parquet scans.
