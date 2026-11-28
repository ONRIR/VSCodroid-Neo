#!/usr/bin/env bash
set -euo pipefail

# VSCodroid Neo: add cmake, ctest and ninja to a C/C++ toolchain ZIP.
#   neo-add-cmake.sh <path to toolchain_cpp.zip>
# The packages come from the Termux repository through the same signed index
# and per-file digest checks the other download scripts use. libandroid-spawn
# is rebuilt for 16 KB pages exactly as download-java.sh does it (Termux's copy
# is 4 KB aligned), from the same pinned source. The rewrite itself is
# neo-add-cmake.py.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ZIP="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
WORK_DIR="${NEO_CMAKE_WORK:-/tmp/neo-cmake-work}"
. "$SCRIPT_DIR/lib/termux-packages.sh"
mkdir -p "$WORK_DIR"
cd "$WORK_DIR"

PK=(cmake ninja libarchive jsoncpp libuv rhash libandroid-spawn)
termux_fetch_index
termux_resolve_packages resolved-cmake.tsv "${PK[@]}"
termux_download_packages "${PK[@]}"
termux_extract_packages "${PK[@]}"

SPAWN_COMMIT="151a3ebdb6e409bcaa2b5aa74ae8e23447bf9e54"
SPAWN_RAW="https://raw.githubusercontent.com/termux/termux-packages/$SPAWN_COMMIT/packages/libandroid-spawn"
SPAWN_SHA_posix_spawn_cpp="5267405b1b14fcbe885bd815d9bd5dde94144dc90b319d6f4be17e47f43bcad3"
SPAWN_SHA_posix_spawn_h="5cc27528237cf17727709eaab624f20878b71013b2eb265e3a6e6dae1e4294a0"
SPAWN_SRC="$WORK_DIR/libandroid-spawn-src"
rm -rf "$SPAWN_SRC"; mkdir -p "$SPAWN_SRC"
for f in posix_spawn.cpp posix_spawn.h; do
    curl -sL --fail --show-error --retry 6 -o "$SPAWN_SRC/$f" "$SPAWN_RAW/$f"
    eval "expected=\$SPAWN_SHA_$(echo "$f" | tr '.' '_')"
    actual=$(sha256sum "$SPAWN_SRC/$f" | cut -d' ' -f1)
    [ "$actual" = "$expected" ] || { echo "ERROR: $f does not match the pinned digest" >&2; exit 1; }
done
NDK_DIR="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-}}"
[ -n "$NDK_DIR" ] || { echo "ERROR: ANDROID_NDK_HOME is not set" >&2; exit 1; }
NDK_BIN="$NDK_DIR/toolchains/llvm/prebuilt/$(uname -s | tr '[:upper:]' '[:lower:]')-$(uname -m)/bin"
(
    cd "$SPAWN_SRC"
    "$NDK_BIN/aarch64-linux-android29-clang++" -O2 -fPIC -I. -c posix_spawn.cpp -o posix_spawn.o
    "$NDK_BIN/aarch64-linux-android29-clang++" -shared posix_spawn.o -o libandroid-spawn.so \
        -Wl,-z,max-page-size=16384 -Wl,-z,common-page-size=16384
    "$NDK_BIN/llvm-strip" --strip-unneeded libandroid-spawn.so
)

python3 "$SCRIPT_DIR/neo-add-cmake.py" "$ZIP" "$WORK_DIR/extracted" "$SPAWN_SRC/libandroid-spawn.so"

# Load check on what was added: architecture, dependencies, 16 KB alignment, as for the rest of the pack.
CHECK="$WORK_DIR/check"
rm -rf "$CHECK"; mkdir -p "$CHECK"
unzip -q "$ZIP" 'usr/bin/cmake' 'usr/bin/ctest' 'usr/bin/ninja' 'usr/lib/*' -d "$CHECK"
BASE_LIB="$SCRIPT_DIR/../android/app/src/main/assets/usr/lib"
for f in "$CHECK/usr/bin/cmake" "$CHECK/usr/bin/ctest" "$CHECK/usr/bin/ninja" \
         "$CHECK/usr/lib/libarchive.so" "$CHECK/usr/lib/libjsoncpp.so" "$CHECK/usr/lib/libuv.so" \
         "$CHECK/usr/lib/librhash.so.1" "$CHECK/usr/lib/libandroid-spawn.so"; do
    python3 "$SCRIPT_DIR/verify-android-elf.py" "$f" --lib-dir "$CHECK/usr/lib" --lib-dir "$BASE_LIB" \
        || { echo "ERROR: ${f#$CHECK/} would not load on a device" >&2; exit 1; }
done
echo "  cmake, ctest, ninja and their libraries verified"
