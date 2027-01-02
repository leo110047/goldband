#!/usr/bin/env bash
set -euo pipefail

runtime_root="${1:-}"
source_root="${2:-}"
case "$runtime_root:$source_root" in
  /*:/*) ;;
  *) echo "prepare workflow root requires absolute runtime and source roots" >&2; exit 2 ;;
esac
case "$runtime_root:$source_root" in
  /:*|*:/) echo "prepare workflow root refuses a filesystem root" >&2; exit 2 ;;
esac

mkdir -p "$runtime_root"
runtime_real="$(cd "$runtime_root" && pwd -P)"
source_real="$(cd "$source_root" && pwd -P)"
# Git Bash and Cygwin mount each drive below `/`, so `/c` is a filesystem root
# there; `cygpath -w` names it `C:\`.
is_filesystem_root() {
  [ "$1" = "/" ] && return 0
  command -v cygpath >/dev/null 2>&1 || return 1
  case "$(cygpath -w "$1")" in
    [A-Za-z]:\\) return 0 ;;
  esac
  return 1
}
if is_filesystem_root "$runtime_real" || is_filesystem_root "$source_real"; then
  echo "prepare workflow root refuses a canonical filesystem root" >&2
  exit 2
fi
workflow_root="$runtime_real/workflows"
if [ "$runtime_real" = "$source_real" ]; then
  mkdir -p "$workflow_root"
else
  rm -rf "$workflow_root"
  mkdir -p "$workflow_root"
fi
