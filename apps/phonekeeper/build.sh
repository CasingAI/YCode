#!/usr/bin/env bash
# Builds the YCode companion APK for HyperOS (Xiaomi) phones.
# Requires Android SDK build-tools + platform (android-33) + JDK javac/keytool.
set -euo pipefail
cd "$(dirname "$0")"

if [ -n "${ANDROID_HOME:-}" ]; then
  SDK="$ANDROID_HOME"
elif [ -n "${ANDROID_SDK_ROOT:-}" ]; then
  SDK="$ANDROID_SDK_ROOT"
elif [ -d "$HOME/AppData/Local/Android/Sdk" ]; then
  SDK="$HOME/AppData/Local/Android/Sdk"
elif [ -d "$HOME/Library/Android/sdk" ]; then
  SDK="$HOME/Library/Android/sdk"
else
  SDK="${HOME}/Android/Sdk"
fi

BT="${ANDROID_BUILD_TOOLS:-$(find "$SDK/build-tools" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sort -V | tail -n 1)}"
PLATFORM="${ANDROID_PLATFORM:-android-33}"
AJ="$SDK/platforms/$PLATFORM/android.jar"
if [ ! -d "$SDK/build-tools" ] || [ -z "$BT" ] || [ ! -f "$AJ" ]; then
  echo "Android SDK/build-tools/platform not found (SDK=$SDK platform=$PLATFORM)" >&2
  exit 1
fi

find_tool() {
  local base="$1"
  for candidate in "$BT/$base" "$BT/$base.exe" "$BT/$base.bat" "$BT/$base.cmd"; do
    if [ -f "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  echo "missing $base in $BT" >&2
  return 1
}

AAPT2="$(find_tool aapt2)"
D8="$(find_tool d8)"
ZIPALIGN="$(find_tool zipalign)"
APKSIGNER="$(find_tool apksigner)"

KEYSTORE="${ANDROID_DEBUG_KEYSTORE:-$HOME/.android/debug.keystore}"
if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  keytool -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android \
    -alias androiddebugkey -dname "CN=Android Debug,O=Android,C=US" \
    -keyalg RSA -keysize 2048 -validity 10000 >/dev/null
fi

BUILD=build
DIST=dist
rm -rf "$BUILD" "$DIST"
mkdir -p "$BUILD/classes" "$BUILD/dex" "$BUILD/gen" "$DIST"

javac -source 8 -target 8 -encoding UTF-8 -bootclasspath "$AJ" -d "$BUILD/classes" \
  src/com/ycode/phonekeeper/*.java
"$D8" --lib "$AJ" --output "$BUILD/dex" "$BUILD"/classes/com/ycode/phonekeeper/*.class --min-api 24
if [ -d res ]; then
  "$AAPT2" compile --dir res -o "$BUILD/res.zip"
  "$AAPT2" link -I "$AJ" --manifest AndroidManifest.xml -o "$BUILD/unsigned.apk" --java "$BUILD/gen" "$BUILD/res.zip"
else
  "$AAPT2" link -I "$AJ" --manifest AndroidManifest.xml -o "$BUILD/unsigned.apk" --java "$BUILD/gen"
fi
jar uf "$BUILD/unsigned.apk" -C "$BUILD/dex" classes.dex
"$ZIPALIGN" -f 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"
"$APKSIGNER" sign --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android \
  --out "$DIST/phonekeeper.apk" "$BUILD/aligned.apk"
"$APKSIGNER" verify "$DIST/phonekeeper.apk"
ls -l "$DIST/phonekeeper.apk"
