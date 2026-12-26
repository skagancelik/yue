#!/usr/bin/env bash
# The package of the yue-publish Lambda (infra/publish.tf): publish.py, the API's handler.py it shares
# helpers with, the title's font and a static arm64 ffmpeg. ffmpeg comes from the imageio-ffmpeg wheel
# (John Van Sickle's 7.0.2 static build), pinned by its sha256.
set -euo pipefail
cd "$(dirname "$0")/.."
out=infra/.build/publish
wheel=imageio_ffmpeg-0.6.0-py3-none-manylinux2014_aarch64.whl
url=https://files.pythonhosted.org/packages/33/e7/1925bfbc563c39c1d2e82501d8372734a5c725e53ac3b31b4c2d081e895b/$wheel
sha=1d47bebd83d2c5fc770720d211855f208af8a596c82d17730aa51e815cdee6dc
rm -rf "$out"
mkdir -p "$out/fonts"
if ! echo "$sha  infra/.build/$wheel" | sha256sum -c --quiet - 2>/dev/null; then
  curl -fsSL --retry 3 -o "infra/.build/$wheel" "$url"
  echo "$sha  infra/.build/$wheel" | sha256sum -c --quiet -
fi
unzip -p "infra/.build/$wheel" imageio_ffmpeg/binaries/ffmpeg-linux-aarch64-v7.0.2 > "$out/ffmpeg"
chmod 755 "$out/ffmpeg"
cp publish/publish.py api/handler.py "$out/"
cp publish/Inter-SemiBold.otf "$out/fonts/"
