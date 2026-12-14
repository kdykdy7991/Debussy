#!/usr/bin/bash
set -euo pipefail

if [[ $# -ne 2 || -z $1 || -z $2 ]]; then
  printf 'Usage: sandbox-fetch URL FILE\n' >&2
  exit 2
fi

url=$1
destination=$2
partial=$(mktemp -- "${destination}.part.XXXXXXXX")
trap 'rm -f -- "$partial"' EXIT

status=$(timeout --kill-after=2s 60s /usr/bin/curl --disable --fail --silent --show-error \
  --globoff --proto '=http,https' --proto-redir '=http,https' --location --max-redirs 5 \
  --connect-timeout 10 --retry 1 --output "$partial" --write-out '%{http_code}' -- "$url")
if [[ $status != 2[0-9][0-9] ]]; then
  printf 'Download failed (HTTP %s)\n' "$status" >&2
  exit 22
fi

mv -fT -- "$partial" "$destination"
