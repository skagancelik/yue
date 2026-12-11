#!/bin/bash
# ACE-Music V1 Flash, the studio's second song model (https://github.com/ACE-Music/ACE-Music-V1-Flash).
# Its own program (`acemusic`, a Rust service with an HTTP API), its own managed Python environment
# and its own weights, all under /opt/yue/ace. Called by setup.sh after YuE2-Turbo (its
# huggingface-cli fetches the weights); a failure here must not stop YuE2 covers, so setup.sh runs
# this as a separate process and only warns when it fails.
set -euo pipefail

# Pinned like TURBO_REF and MODELS: bump deliberately, the release and the weights together.
ACE_VERSION=v0.1.0
ACE_SHA256=125a6c927ba3f48c25d82b7b51583cebbe9c158bcc8475e2ad94be42b5e8a77b   # acemusic-linux-x86_64.tar.gz
ACE_MODEL=ACE-Music/ACE-Music-V1-Flash
ACE_MODEL_REVISION=c01db1a4d8a63356c1cc624fe7a170b2cb98176d
YUE=/opt/yue
ACE=$YUE/ace
STAMP="$ACE_VERSION $ACE_MODEL@$ACE_MODEL_REVISION lm dit decoder"
export PATH=/usr/local/bin:$PATH
# The program keeps its settings, uv and runtime under HOME and ACEMUSIC_RUNTIME_DIR: both inside
# /opt/yue/ace (ace-serve.service uses the same).
export HOME=$ACE/home ACEMUSIC_RUNTIME_DIR=$ACE/runtime HF_HOME=$YUE/hf

if [ "$(cat $ACE/.installed 2>/dev/null)" = "$STAMP" ]; then
  exit 0
fi
# After a failed install, retry at most once a day instead of on every boot.
if [ -f $ACE/.failed ] && [ $(( $(date +%s) - $(stat -c %Y $ACE/.failed) )) -lt 86400 ]; then
  echo "ACE-Music install failed recently; skipping (delete $ACE/.failed to retry now)"
  exit 1
fi
mkdir -p $ACE/bin $ACE/home $ACE/models $ACE/songs
trap 'touch $ACE/.failed' ERR
rm -f $ACE/.installed

echo "::step:: ACE-Music kuruluyor (program)"
archive=$ACE/acemusic.tar.gz
curl -fsSL --retry 3 -o $archive \
  "https://github.com/ACE-Music/ACE-Music-V1-Flash/releases/download/$ACE_VERSION/acemusic-linux-x86_64.tar.gz"
echo "$ACE_SHA256  $archive" | sha256sum -c --quiet
tar -xOf $archive acemusic > $ACE/bin/acemusic.new
chmod 755 $ACE/bin/acemusic.new
mv -f $ACE/bin/acemusic.new $ACE/bin/acemusic
rm -f $archive
$ACE/bin/acemusic --version

# The release's own uv.lock (PyTorch + vLLM for an NVIDIA GPU), ~8 GB.
echo "::step:: ACE-Music kuruluyor (Python ortamı, ~8 GB)"
$ACE/bin/acemusic setup --json

# The weights the service loads on a 24 GB card: the BF16 language model, the DiT and the audio
# decoder (~10 GB). The pinned revision, not the hub's latest, so a song replays on the same weights.
echo "::step:: ACE-Music model dosyaları indiriliyor (~10 GB)"
$YUE/turbo/.venv/bin/huggingface-cli download "$ACE_MODEL" --revision "$ACE_MODEL_REVISION" \
  --local-dir $ACE/models --include "lm/*" "dit/*" "decoder/*" "config.json" "LICENSE*" >/dev/null
for part in lm dit decoder; do
  [ -f $ACE/models/$part/config.json ] || { echo "ACE-Music: $part missing" >&2; false; }
done
rm -rf $ACE/models/.cache

echo "$STAMP" > $ACE/.installed
rm -f $ACE/.failed
