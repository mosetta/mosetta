#!/usr/bin/env bash
# Scheduled idempotent mark-and-sweep GC wrapper for Mosetta VPS installations.
# Defaults to dry-run; pass `--apply` or set `GC_APPLY=1` to delete orphaned objects.
#
# Required env (or /opt/mosetta/deploy/vps/.gc.env with chmod 600):
#   MOSETTA_API_ORIGIN="https://api.example.com"
#   MOSETTA_OPERATOR_TOKEN="<program token with @mosetta/cabinet.operate>"
# Optional env:
#   GC_APPLY=0               # 1 to apply deletions (0 = dry-run)
#   GC_KEEP_REVISIONS=10     # published rollback window K
#   GC_GRACE_HOURS=24        # grace window protecting fresh objects / pushes
set -euo pipefail

ENV_FILE="${MOSETTA_GC_ENV_FILE:-/opt/mosetta/deploy/vps/.gc.env}"
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

API_ORIGIN="${MOSETTA_API_ORIGIN:?MOSETTA_API_ORIGIN is required (e.g. https://api.mosetta.link)}"
OPERATOR_TOKEN="${MOSETTA_OPERATOR_TOKEN:?MOSETTA_OPERATOR_TOKEN is required}"
KEEP_REVISIONS="${GC_KEEP_REVISIONS:-10}"
GRACE_HOURS="${GC_GRACE_HOURS:-24}"
APPLY="${GC_APPLY:-0}"

for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    --dry-run) APPLY=0 ;;
    *)
      echo "usage: $0 [--dry-run | --apply]" >&2
      exit 2
      ;;
  esac
done

if [[ "$APPLY" == "1" ]]; then
  PAYLOAD="{\"dryRun\":false,\"apply\":true,\"keepRevisions\":${KEEP_REVISIONS},\"graceWindowHours\":${GRACE_HOURS}}"
else
  PAYLOAD="{\"dryRun\":true,\"apply\":false,\"keepRevisions\":${KEEP_REVISIONS},\"graceWindowHours\":${GRACE_HOURS}}"
fi

curl -fsS --connect-timeout 10 --max-time 300 \
  -X POST \
  -H "Authorization: Bearer ${OPERATOR_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "${PAYLOAD}" \
  "${API_ORIGIN%/}/v1/operator/gc"
echo ""
