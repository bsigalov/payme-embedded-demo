#!/usr/bin/env bash
# Builds the downloadable code archive from the committed files of HEAD (git archive), so an untracked or ignored file
# (.env, node_modules, shots/, logs) can never be in it. Writes payme-demo.zip and payme-demo.sha into the output folder.
# Usage: scripts/make-zip.sh [output-folder]   (default: ./dist; the server reads ZIP_DIR, default ./dist)
set -euo pipefail
cd "$(dirname "$0")/.."
out="${1:-dist}"
mkdir -p "$out"
sha="$(git rev-parse --short=12 HEAD)"
git archive --format=zip --prefix=payme-embedded-demo/ -o "$out/payme-demo.zip.tmp" HEAD
mv "$out/payme-demo.zip.tmp" "$out/payme-demo.zip"
printf '%s\n' "$sha" > "$out/payme-demo.sha"
echo "payme-demo.zip: $(wc -c < "$out/payme-demo.zip" | tr -d ' ') bytes, commit $sha"
