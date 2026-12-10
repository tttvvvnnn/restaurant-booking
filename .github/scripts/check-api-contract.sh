#!/usr/bin/env bash
set -euo pipefail

if git diff --exit-code HEAD -- backend/openapi.json frontend/src/api-schema.d.ts; then
  exit 0
fi

echo "::error::Generated API contracts differ from the committed files. Regenerate and commit both contract files."
cat >&2 <<'EOF'
From the repository root, run:
  (cd backend && uv run --locked python export_openapi.py > openapi.json)
  (cd frontend && npm ci && npm run api:generate)
Commit backend/openapi.json and frontend/src/api-schema.d.ts with your API changes.
EOF
exit 1
