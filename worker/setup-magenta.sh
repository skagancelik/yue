#!/bin/bash
# Eşlik: Magenta RealTime 3 (mrt3_base, https://github.com/magenta/magenta-realtime) in its own
# Python environment with MLX's CUDA backend: the official audio-to-audio path (the exported .mlxfn
# model and SpectroStream step encoder) runs on the NVIDIA card as it does on a Mac. Called by
# setup.sh; a failure here must not stop anything else, so setup.sh runs this as a separate process
# and only warns when it fails.
set -euo pipefail

# Pinned like TURBO_REF: the code commit, MLX, and the files of the public bucket by generation
# (a generation never changes) and md5. Bump deliberately, together.
MRT_REF=2adbefaa4d312f8f795deb201d239560e58370eb   # magenta-realtime main, 2026-12-10 (magenta-rt 3.0.0)
MLX_VERSION=0.32.1                                 # the version magenta-rt[mlx] pins
# MLX compiles its CUDA kernels at run time (NVRTC) and looks for the CUDA headers in
# site-packages/nvidia/cuda_runtime/include, which mlx-cuda-12 does not pull in itself.
CUDART_VERSION=12.9.79
BUCKET=https://storage.googleapis.com/magenta-rt-public/magenta-rt-3
# path  generation  md5
FILES="
models/mrt3_base/mrt3_base.mlxfn 1796754504342864 4d03403efbb05d08241d3b9f9d00dcc6
models/mrt3_base/mrt3_base_state.safetensors 1796754468093136 3d4d7528d67535688a637b31fc1b3eff
resources/musiccoca/audio_preprocessor.tflite 1796754522157931 ab14086d12a67214ef1b2b6bf4663e16
resources/musiccoca/mapper.tflite 1796754540589083 025a1b0c8be165c965cf46a16dc56ac0
resources/musiccoca/music_encoder.tflite 1796754540148853 e09377ee85e6502f90448d2d456d940a
resources/musiccoca/pretrained_vector_quantizer.tflite 1796754525250337 dd78d0feb34987d4e7c89a149495c59a
resources/musiccoca/spm.model 1796754520747902 662153781f7687d2a4cf0d3bafc16fd9
resources/musiccoca/text_encoder.tflite 1796754539311703 3f07d29e661226c8e4ecf3c453a90cba
resources/spectrostream/decoder.safetensors 1796754538801094 b19bc0a2285450c741f5283ac9e8da4b
resources/spectrostream/encoder.safetensors 1796754532882871 33f310bd3b7f9de0b10f6ea0ce2b1ebe
resources/spectrostream/quantizer.safetensors 1796754538192336 4b6b6befa71db8ba5dcc0a51d7070a25
resources/spectrostream/spectrostream_encoder_step.mlxfn 1796754539768654 af0c554aa35cf1c4f14c934eecd0635b
resources/spectrostream/spectrostream_encoder_step_state.safetensors 1796754520819411 c133784119fefaf59928fda5ecbb6944
"
YUE=/opt/yue
MRT=$YUE/mrt
STAMP="$MRT_REF mlx==$MLX_VERSION cudart==$CUDART_VERSION $(echo $FILES | md5sum | cut -c1-12)"
export PATH=/usr/local/bin:$PATH

if [ "$(cat $MRT/.installed 2>/dev/null)" = "$STAMP" ]; then
  exit 0
fi
# After a failed install, retry at most once a day instead of on every boot.
if [ -f $MRT/.failed ] && [ $(( $(date +%s) - $(stat -c %Y $MRT/.failed) )) -lt 86400 ]; then
  echo "Magenta install failed recently; skipping (delete $MRT/.failed to retry now)"
  exit 1
fi
mkdir -p $MRT
trap 'touch $MRT/.failed' ERR
rm -f $MRT/.installed

echo "::step:: Eşlik modeli (Magenta RealTime) kuruluyor"
rm -rf $MRT/.venv
uv venv -q --python 3.12 $MRT/.venv
UV_CACHE_DIR=$YUE/uv-cache uv pip install -q --python $MRT/.venv/bin/python \
  "magenta-rt @ git+https://github.com/magenta/magenta-realtime@$MRT_REF" \
  "mlx[cuda12]==$MLX_VERSION" "nvidia-cuda-runtime-cu12==$CUDART_VERSION" \
  "sequence-layers[mlx]>=0.3" flax typing_extensions soundfile
rm -rf $YUE/uv-cache

# ~3.4 GB: the model as exported for MLX, MusicCoCa (style text -> tokens) and SpectroStream.
echo "::step:: Eşlik modeli dosyaları indiriliyor (~3.4 GB)"
home=$MRT/home/magenta-rt-v3      # MAGENTA_HOME=$MRT/home (the library adds magenta-rt-v3)
echo "$FILES" | while read -r path generation md5; do
  [ -n "$path" ] || continue
  target=$home/$path
  if [ "$(md5sum "$target" 2>/dev/null | cut -d' ' -f1)" != "$md5" ]; then
    mkdir -p "$(dirname "$target")"
    curl -fsSL --retry 3 -o "$target.part" "$BUCKET/$path?generation=$generation"
    echo "$md5  $target.part" | md5sum -c --quiet
    mv -f "$target.part" "$target"
  fi
done

# The CUDA backend must be there (on the CPU the exported model does not even load), and it must
# compile kernels: a fused (compiled) op goes through NVRTC and the CUDA headers, as the model does.
MAGENTA_HOME=$MRT/home $MRT/.venv/bin/python -c "
import mlx.core as mx
assert mx.cuda.is_available(), 'MLX CUDA backend not available'
y = mx.compile(lambda x: mx.sin(x) * 2 + mx.exp(-x))(mx.ones((64,), dtype=mx.bfloat16))
mx.eval(y)
from magenta_rt import MagentaRTA2AMlxfn
print('mlx', mx.__version__, mx.default_device(), 'jit ok')"

echo "$STAMP" > $MRT/.installed
rm -f $MRT/.failed
