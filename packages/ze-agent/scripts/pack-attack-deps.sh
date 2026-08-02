#!/bin/sh
# pack-attack-deps.sh — pack the unpublished workspace dependencies of
# ze-agent into attack-deps/*.tgz for the Dockerfile.attack build (§13.6).
#
# @earendil-works/pi-agent-core and pi-ai are on npm, but pi-client,
# pi-protocol and pi-tui are not (404) — and a global install inside the
# image cannot resolve them. Packing all five keeps the set uniform; the
# Dockerfile pins them via package.json `overrides` so transitive deps
# resolve to the tarballs too.
#
# Run from the repo root:  sh packages/ze-agent/scripts/pack-attack-deps.sh
set -eu

OUT="$(dirname "$0")/../attack-deps"
mkdir -p "$OUT"
rm -f "$OUT"/*.tgz

for pkg in agent-core ai client protocol tui; do
	tarball=$(npm pack --workspace "@earendil-works/pi-$pkg" --pack-destination "$OUT" | grep '\.tgz$' | tail -1)
	echo "packed $tarball"
done

echo "attack-deps ready at $OUT"
