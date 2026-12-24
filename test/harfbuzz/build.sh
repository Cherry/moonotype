#!/bin/sh
# Builds harfbuzz.wasm: build.sh <HarfBuzz checkout> <WASI SDK>
# The one here is c8f3caa93552614c7f2dac71d506671fbe07dacf, which Chromium used in December 2026.
set -e
here=$(cd "$(dirname "$0")" && pwd)
src=$(mktemp -d)
trap 'rm -rf "$src"' EXIT
cp -r "$1/src/." "$src"
node "$here/count.js" "$src"
"$2/bin/clang++" --target=wasm32-wasip1 --sysroot="$2/share/wasi-sysroot" -O2 -fno-exceptions -fno-rtti -std=c++17 \
	-DHB_NO_MT -DHB_NO_MMAP -DHB_NO_GETENV -DHB_NO_SETLOCALE -DHB_NO_PRAGMA_GCC_DIAGNOSTIC_ERROR -I"$src" \
	-mexec-model=reactor -Wl,-z,stack-size=4194304 -Wl,--initial-memory=67108864 "$here/shim.cc" -o "$here/harfbuzz.wasm"
