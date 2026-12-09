#!/bin/bash
# Lyric check (Whisper on the separated vocals) in its own venv, apart from the separator's.
# Optional like the separator: setup.sh only warns when this fails.
set -euo pipefail

TRANSFORMERS_VERSION=4.57.6                                # pinned, bump deliberately
WHISPER=openai/whisper-large-v3-turbo
WHISPER_REVISION=41f01f3fe87f28c78e2fbf8b568835947dd65ed9  # keep in sync with lyric_check.py
STAMP="$TRANSFORMERS_VERSION $WHISPER_REVISION"
YUE=/opt/yue
ASR=$YUE/asr
export PATH=/usr/local/bin:$PATH
export HF_HOME=$ASR/hf

if [ "$(cat $ASR/.installed 2>/dev/null)" = "$STAMP" ]; then
  exit 0
fi
if [ -f $ASR/.failed ] && [ $(( $(date +%s) - $(stat -c %Y $ASR/.failed) )) -lt 86400 ]; then
  echo "lyric check install failed recently; skipping (delete $ASR/.failed to retry now)"
  exit 1
fi
mkdir -p $ASR
trap 'touch $ASR/.failed' ERR

echo "::step:: Söz netliği ölçümü kuruluyor"
rm -rf $ASR/.venv $ASR/.installed
uv venv -q --python 3.12 $ASR/.venv
UV_CACHE_DIR=$YUE/uv-cache uv pip install -q --python $ASR/.venv/bin/python torch==2.10.0 \
  --index-url https://download.pytorch.org/whl/cu128
UV_CACHE_DIR=$YUE/uv-cache uv pip install -q --python $ASR/.venv/bin/python \
  "transformers==$TRANSFORMERS_VERSION" numpy
rm -rf $YUE/uv-cache
$ASR/.venv/bin/python -c "from huggingface_hub import snapshot_download; snapshot_download('$WHISPER', revision='$WHISPER_REVISION', allow_patterns=['*.json', '*.safetensors', '*.txt'])"
echo "$STAMP" > $ASR/.installed
rm -f $ASR/.failed
