#!/bin/bash
# The Apple Silicon imageio build lacks libxvid. Keep the existing full media
# runtime unchanged. Only raw video and pre-encoded audio reach this helper.
set -euo pipefail
export MACOSX_DEPLOYMENT_TARGET=12.0
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/runtime/mac-arm64/youtube-tools/ffmpeg-xvid"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
fetch() {
  curl -fsSL --retry 3 --connect-timeout 30 --max-time 600 --proto '=https' --proto-redir '=https' -o "$1" "$2"
  printf '%s  %s\n' "$3" "$1" | shasum -a 256 -c -
  tar -xzf "$1"
}
fetch xvid.tar.gz https://downloads.xvid.com/downloads/xvidcore-1.3.7.tar.gz \
  abbdcbd39555691dd1c9b4d08f0a031376a3b211652c0d8b3b8aa9be1303ce2d
fetch ffmpeg.tar.gz https://codeload.github.com/FFmpeg/FFmpeg/tar.gz/refs/tags/n8.1.1 \
  918929faccab2700c9cc7be2531c0b74f054a4dd5d3862bc485b0ab17af76486
cd xvidcore/build/generic
./configure --host=aarch64-apple-darwin --prefix="$work/out" --disable-assembly
make -j4
cp '=build/libxvidcore.a' "$work/"
cd "$work/FFmpeg-n8.1.1"
./configure --disable-everything --disable-autodetect --disable-network --disable-doc \
  --disable-ffprobe --disable-ffplay --disable-debug --disable-avdevice \
  --enable-gpl --enable-libxvid --enable-encoder=libxvid \
  --enable-decoder=rawvideo,mp3,ac3,pcm_s16le --enable-parser=mpegaudio,ac3 \
  --enable-demuxer=nut,yuv4mpegpipe,rawvideo --enable-protocol=file,pipe \
  --enable-muxer=avi --enable-filter=scale,format \
  --extra-cflags="-I$work/xvidcore/src" --extra-ldflags="-L$work"
make -j4 ffmpeg
./ffmpeg -hide_banner -encoders | grep 'libxvid'
mkdir -p "$(dirname "$out")"
install -m 755 ffmpeg "$out"
