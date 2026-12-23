#!/usr/bin/env bash
# Checks a release's tag, and says whether it is the highest version, which becomes `latest`.
# Usage: scripts/newest.sh <tag>, with all tags on the input, one on each line
set -euo pipefail

number='(0|[1-9][0-9]*)'
version="v$number\.$number\.$number"
if [[ ! $1 =~ ^$version(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$ ]]; then
  echo "$1 isn't a version. Use a tag such as v1.2.3 or v1.2.3-beta.1." >&2
  exit 1
fi
# Test versions never count, not even when they are the highest.
highest=$( (echo "$1" && sed 's#^refs/tags/##') | grep -xE "$version" | sort -V | tail -n 1 || true)
if [[ $1 == "$highest" ]]; then echo "newest=true"; else echo "newest=false"; fi
