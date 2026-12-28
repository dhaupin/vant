#!/bin/bash
# VANT Loader - delegate to the current Node loader (bin/load.js).
#
# Usage: ./bin/load.sh [name] [-h|--help]
#   name: optional brain name such as public or private; with no name the
#         loader reads config.ini MODEL_PATH or the active brain.

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$SCRIPT_DIR/load.js" "$@"
