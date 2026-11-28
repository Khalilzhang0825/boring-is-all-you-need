#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
if [ -f "$SCRIPT_DIR/../../bin/harness.js" ]; then
  exec node "$SCRIPT_DIR/../../bin/harness.js" git-pre-commit "$@"
fi

if command -v harness >/dev/null 2>&1; then
  exec harness git-pre-commit "$@"
fi

echo "boring-harness: could not locate bin/harness.js" >&2
exit 1
