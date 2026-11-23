#!/usr/bin/env bash
# Atomic SereneDB (spicyengine) index rollout script executed on the DigitalOcean Droplet by CI.
# Usage: rollout-serenedb.sh --dataset-manifest <path> --lock-sha256 <hex64> [--rebuild]
set -euo pipefail

DATASET_MANIFEST=""
LOCK_SHA256=""
REBUILD_FLAG=""
SERVE_PORT="${SERENEDB_HTTP_PORT:-8090}"
STATE_DIR="${SPICYENGINE_STATE_DIR:-/var/lib/spicyengine/runtime}"
DATA_MOUNT="${SPICYENGINE_DATA_MOUNT:-/var/lib/spicyengine/data}"
SPICYENGINE_PROJECT="${SPICYENGINE_PROJECT_DIR:-/opt/spicyengine}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dataset-manifest)
      DATASET_MANIFEST="$2"
      shift 2
      ;;
    --lock-sha256)
      LOCK_SHA256="$2"
      shift 2
      ;;
    --rebuild)
      REBUILD_FLAG="--rebuild"
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$DATASET_MANIFEST" || ! -f "$DATASET_MANIFEST" ]]; then
  echo "Missing or unreadable --dataset-manifest file." >&2
  exit 2
fi

if [[ ! "$LOCK_SHA256" =~ ^[a-f0-9]{64}$ ]]; then
  echo "--lock-sha256 must be a 64-character lowercase hex digest." >&2
  exit 2
fi

mkdir -p "$STATE_DIR" "$DATA_MOUNT"

# Copy immutable release-scoped manifest before atomic publish
STAGE_MANIFEST="${STATE_DIR}/dataset.${LOCK_SHA256:0:16}.json"
cp "$DATASET_MANIFEST" "$STAGE_MANIFEST"
ln -sfn "$STAGE_MANIFEST" "${STATE_DIR}/dataset.json"

uv run --project "$SPICYENGINE_PROJECT" spicyengine start --mount "$DATA_MOUNT"
if [[ -n "$REBUILD_FLAG" ]]; then
  uv run --project "$SPICYENGINE_PROJECT" spicyengine publish "${STATE_DIR}/dataset.json" --rebuild
else
  uv run --project "$SPICYENGINE_PROJECT" spicyengine publish "${STATE_DIR}/dataset.json"
fi

# Verify HTTP readiness on /v1/catalogs before returning success to CI
for attempt in $(seq 1 20); do
  if body="$(curl -fsS --max-time 5 "http://127.0.0.1:${SERVE_PORT}/v1/catalogs" 2>/dev/null)"; then
    cfg_ver="$(printf '%s' "$body" | jq -r '.configVersion // empty')"
    if [[ -n "$cfg_ver" ]]; then
      printf '{"status":"ready","lockSha256":"%s","configVersion":"%s"}\n' "$LOCK_SHA256" "$cfg_ver"
      exit 0
    fi
  fi
  sleep 1
done

echo "SereneDB /v1/catalogs did not report ready within 20s after rollout." >&2
exit 1
