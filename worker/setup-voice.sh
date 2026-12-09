#!/bin/bash
# The voice model (GAME, openvpi's singing-voice-to-notes model) in its own small CPU venv.
# Called by setup.sh; a failure here must not stop covers or SheetSage2 transcription, so setup.sh
# runs this as a separate process and only warns when it fails.
set -euo pipefail

GAME_VERSION=v1.0.3   # pinned, bump deliberately (and GAME_SHA256 with it)
GAME_MODEL=GAME-1.0.3-medium-onnx
GAME_SHA256=5b7a21e64c6310efac399f5d12838fffa70565be162436b5a4a65f290721e7d8
YUE=/opt/yue
VOICE=$YUE/voice
STAMP="$GAME_VERSION $GAME_MODEL onnxruntime==1.32.0"
export PATH=/usr/local/bin:$PATH

if [ "$(cat $VOICE/.installed 2>/dev/null)" = "$STAMP" ]; then
  exit 0
fi
# After a failed install, retry at most once a day instead of on every boot.
if [ -f $VOICE/.failed ] && [ $(( $(date +%s) - $(stat -c %Y $VOICE/.failed) )) -lt 86400 ]; then
  echo "voice model install failed recently; skipping (delete $VOICE/.failed to retry now)"
  exit 1
fi
mkdir -p $VOICE
trap 'touch $VOICE/.failed' ERR

echo "::step:: Ses modeli (GAME) kuruluyor"
rm -rf $VOICE/.venv $VOICE/model $VOICE/.installed
uv venv -q --python 3.12 $VOICE/.venv
UV_CACHE_DIR=$YUE/uv-cache uv pip install -q --python $VOICE/.venv/bin/python \
  onnxruntime==1.32.0 librosa==0.11.0 soundfile==0.14.0
rm -rf $YUE/uv-cache
curl -fsSL -o $VOICE/model.zip "https://github.com/openvpi/GAME/releases/download/$GAME_VERSION/$GAME_MODEL.zip"
echo "$GAME_SHA256  $VOICE/model.zip" | sha256sum -c --quiet
python3 -c "import zipfile, sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" $VOICE/model.zip $VOICE
mv $VOICE/$GAME_MODEL $VOICE/model
rm -f $VOICE/model.zip
$VOICE/.venv/bin/python -c "import onnxruntime, librosa"
echo "$STAMP" > $VOICE/.installed
rm -f $VOICE/.failed
