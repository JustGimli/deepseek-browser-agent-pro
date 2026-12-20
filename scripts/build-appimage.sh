#!/usr/bin/env bash
# Builds dist/DeepSeek_Agent-<version>-x86_64.AppImage (Linux x64). Downloads Node and appimagetool into build/cache/.
set -euo pipefail

NODE_VERSION="v22.12.0"   # Node LTS; bump here
NODE_TARBALL="node-${NODE_VERSION}-linux-x64.tar.xz"
NODE_BASE_URL="https://nodejs.org/dist/${NODE_VERSION}"
APPIMAGETOOL_URL="https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CACHE="$ROOT/build/cache"
APPDIR="$ROOT/build/AppDir"
LIB="$APPDIR/usr/lib/deepseek-agent"
VERSION="$(node -p "require('$ROOT/package.json').version")"
OUT="$ROOT/dist/DeepSeek_Agent-${VERSION}-x86_64.AppImage"

mkdir -p "$CACHE" "$ROOT/dist"

[ -s "$CACHE/$NODE_TARBALL" ] || { curl -fL --retry 3 -o "$CACHE/$NODE_TARBALL.part" "$NODE_BASE_URL/$NODE_TARBALL" && mv "$CACHE/$NODE_TARBALL.part" "$CACHE/$NODE_TARBALL"; }
curl -fsSL --retry 3 -o "$CACHE/SHASUMS256.txt" "$NODE_BASE_URL/SHASUMS256.txt"
(cd "$CACHE" && grep " $NODE_TARBALL\$" SHASUMS256.txt | sha256sum -c -) || { rm -f "$CACHE/$NODE_TARBALL"; echo "Node checksum mismatch" >&2; exit 1; }

# ponytail: appimagetool 'continuous' has no pinned checksum; pin a release tag + sha256 if supply-chain matters.
[ -s "$CACHE/appimagetool" ] || { curl -fL --retry 3 -o "$CACHE/appimagetool.part" "$APPIMAGETOOL_URL" && mv "$CACHE/appimagetool.part" "$CACHE/appimagetool"; }
chmod +x "$CACHE/appimagetool"

rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin" "$LIB"
tar -xJf "$CACHE/$NODE_TARBALL" -C "$APPDIR/usr/bin" --strip-components=2 "node-${NODE_VERSION}-linux-x64/bin/node"

cp -r "$ROOT/src" "$LIB/src"
cp "$ROOT/package.json" "$ROOT/package-lock.json" "$LIB/"
(cd "$LIB" && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev --ignore-scripts)

install -m 755 "$ROOT/packaging/AppRun" "$APPDIR/AppRun"
cp "$ROOT/packaging/deepseek-agent.desktop" "$ROOT/packaging/deepseek-agent.svg" "$APPDIR/"
ln -s deepseek-agent.svg "$APPDIR/.DirIcon"

export ARCH=x86_64
if ! "$CACHE/appimagetool" "$APPDIR" "$OUT" 2>/dev/null; then
  "$CACHE/appimagetool" --appimage-extract-and-run "$APPDIR" "$OUT"   # no FUSE
fi
echo "Built $OUT"
