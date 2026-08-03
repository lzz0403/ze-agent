#!/bin/sh
# fetch-wsrx.sh — vendor the wsrx CLI (WebSocketReflectorX) into attack-deps/
# for the attack image build (§13.6, F9). attack-deps/ is gitignored: run
# this once per machine before `docker build -f Dockerfile.attack`.
#
#   sh packages/ze-agent/scripts/fetch-wsrx.sh            # direct download
#   HTTPS_PROXY=http://127.0.0.1:7890 sh .../fetch-wsrx.sh # via proxy
#
# Pinned release: wsrx-cli 0.5.17 linux-musl x86_64 (musl static — runs on
# any libc). The sha256 is the digest published on the release page; the
# script refuses to install a mismatch.
set -eu

VERSION="0.5.17"
ARCHIVE="wsrx-cli-${VERSION}-linux-musl-x86_64.tar.gz"
URL="https://github.com/XDSEC/WebSocketReflectorX/releases/download/${VERSION}/${ARCHIVE}"
SHA256="298d3aa87bd3789a5032697d7e52e5130494be551b46472978b46b0efd481b24"
DEST="$(cd "$(dirname "$0")/.." && pwd)/attack-deps/${ARCHIVE}"

mkdir -p "$(dirname "$DEST")"
if [ -f "$DEST" ] && echo "$SHA256  $DEST" | sha256sum -c - >/dev/null 2>&1; then
	echo "wsrx ${VERSION} already vendored: $DEST"
	exit 0
fi

echo "downloading $URL"
curl -fL --retry 3 -o "$DEST" "$URL"
echo "$SHA256  $DEST" | sha256sum -c -
echo "vendored: $DEST"
