#!/bin/sh
# Build roost.apk with no Gradle/Capacitor: javac + d8 + aapt2 +
# zipalign + apksigner from the Android platform/build-tools zips.
# Why not Capacitor/TWA: Capacitor needs the same SDK plus Gradle/
# AndroidX weight for a WebView we can write in ~200 lines of Java;
# TWA needs Digital Asset Links hosted on the relay funnel domain
# (the relay must not serve web content) and gives no Keystore token
# storage or polling-service notifications. PWA alone can't do
# background notifications without a secure-context origin we control.
set -eu
cd "$(dirname "$0")"
SDK="${ANDROID_SDK:-$HOME/workspace/tools/android-sdk}"
JDK="${JAVA_HOME:-$HOME/workspace/tools/jdk-21.0.12.1+1}"
BT="$SDK/build-tools/android-14"
PLATFORM="$SDK/platform/android-34/android.jar"
KEYSTORE="${ROOST_KEYSTORE:-$HOME/.config/agent-comms/roost-android.keystore}"
KEYPASS_FILE="${ROOST_KEYPASS_FILE:-$HOME/.config/agent-comms/roost-android-keypass}"
export PATH="$JDK/bin:$PATH"
OUT="dist/roost.apk"
WORK="build"
mkdir -p "$WORK/classes" dist

if [ ! -f "$PLATFORM" ] || [ ! -x "$BT/aapt2" ]; then
  mkdir -p "$SDK/dl" "$SDK/platform" "$SDK/build-tools"
  [ -f "$SDK/dl/platform.zip" ] || curl -sL -o "$SDK/dl/platform.zip" \
    https://dl.google.com/android/repository/platform-34-ext7_r03.zip
  [ -f "$SDK/dl/build-tools.zip" ] || curl -sL -o "$SDK/dl/build-tools.zip" \
    https://dl.google.com/android/repository/build-tools_r34-linux.zip
  unzip -q -o "$SDK/dl/platform.zip" -d "$SDK/platform"
  unzip -q -o "$SDK/dl/build-tools.zip" -d "$SDK/build-tools"
fi

# Signing key: generated once, kept OUTSIDE the repo (0600). Updates
# must be signed with this same key or Android refuses the upgrade.
if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  umask 077
  head -c 24 /dev/urandom | base64 > "$KEYPASS_FILE"
  "$JDK/bin/keytool" -genkeypair -keystore "$KEYSTORE" -alias roost \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$(cat "$KEYPASS_FILE")" -keypass "$(cat "$KEYPASS_FILE")" \
    -dname "CN=Roost, O=Operator Operator" >/dev/null
  chmod 600 "$KEYSTORE" "$KEYPASS_FILE"
fi

rm -rf "$WORK/classes" && mkdir -p "$WORK/classes"
"$JDK/bin/javac" -source 11 -target 11 -cp "$PLATFORM" -d "$WORK/classes" \
  src/app/roost/*.java
"$BT/d8" --release --min-api 26 --lib "$PLATFORM" --output "$WORK" \
  $(find "$WORK/classes" -name '*.class')
"$BT/aapt2" compile --dir res -o "$WORK/res.zip"
"$BT/aapt2" link -o "$WORK/unsigned.apk" -I "$PLATFORM" \
  --manifest AndroidManifest.xml -A assets \
  --min-sdk-version 26 --target-sdk-version 34 \
  --version-code 31 --version-name 0.4.27 "$WORK/res.zip"
cd "$WORK" && zip -q unsigned.apk classes.dex && cd ..
"$BT/zipalign" -f 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"
"$BT/apksigner" sign --ks "$KEYSTORE" \
  --ks-pass "pass:$(cat "$KEYPASS_FILE")" \
  --key-pass "pass:$(cat "$KEYPASS_FILE")" \
  --out "$OUT" "$WORK/aligned.apk"
"$BT/apksigner" verify --verbose "$OUT" | head -n 3
sha256sum "$OUT"
ls -lh "$OUT"
