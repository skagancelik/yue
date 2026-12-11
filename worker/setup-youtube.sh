#!/bin/bash
# YouTube import (agent.py fetch_youtube): yt-dlp's standalone build and Deno, its JavaScript
# runtime for YouTube's player challenges. YouTube changes often and yt-dlp follows within days, so
# yt-dlp is refreshed when older than a day. Best effort: a failure here never stops the box.
set -uo pipefail
BIN=/opt/yue/bin
mkdir -p "$BIN"

fresh() { [ -x "$1" ] && [ -n "$(find "$1" -mmin -1440 2>/dev/null)" ]; }

if ! fresh "$BIN/yt-dlp"; then
  if curl -fsSL --retry 3 -m 120 -o "$BIN/yt-dlp.new" \
      https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux; then
    chmod 755 "$BIN/yt-dlp.new" && mv -f "$BIN/yt-dlp.new" "$BIN/yt-dlp" && echo "yt-dlp $("$BIN/yt-dlp" --version)"
  else
    rm -f "$BIN/yt-dlp.new"; echo "yt-dlp download failed" >&2
  fi
fi

if [ ! -x "$BIN/deno" ]; then
  tmp=$(mktemp -d)
  if curl -fsSL --retry 3 -m 120 -o "$tmp/deno.zip" \
      https://github.com/denoland/deno/releases/latest/download/deno-x86_64-unknown-linux-gnu.zip \
      && python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extract('deno', sys.argv[2])" "$tmp/deno.zip" "$tmp"; then
    chmod 755 "$tmp/deno" && mv -f "$tmp/deno" "$BIN/deno" && "$BIN/deno" --version | head -1
  else
    echo "deno download failed" >&2
  fi
  rm -rf "$tmp"
fi
exit 0
