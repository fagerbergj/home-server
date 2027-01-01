#!/usr/bin/env bash
set -euo pipefail

API_LEVEL="${API_LEVEL:?set API_LEVEL (e.g. 36 or 24)}"
SYS_IMG="system-images;android-${API_LEVEL};google_apis;x86_64"
AVD_NAME="${AVD_NAME:-quack_api_${API_LEVEL}}"
EMULATOR_DEVICE="${EMULATOR_DEVICE:-pixel_6}"
EMULATOR_CORES="${EMULATOR_CORES:-4}"
EMULATOR_RAM_MB="${EMULATOR_RAM_MB:-3072}"
ADB_FORWARD_PORT="${ADB_FORWARD_PORT:-5556}"
SDK_CACHE="${SDK_CACHE:-/sdk-cache}"
ADB_DIR="${ANDROID_USER_HOME:-/root/.android}"

mkdir -p "$SDK_CACHE" "$ADB_DIR"

# Serialize shared ADB keygen and SDK/system-image downloads across target & min containers.
(
  flock -x 200
  if [ ! -f "$ADB_DIR/adbkey" ]; then
    adb keygen "$ADB_DIR/adbkey"
  fi
  chmod 600 "$ADB_DIR/adbkey" || true

  yes | sdkmanager --sdk_root="$SDK_CACHE" --licenses >/dev/null 2>&1 || true

  need_pkgs=()
  [ -x "$SDK_CACHE/emulator/emulator" ] || need_pkgs+=("emulator")
  [ -x "$SDK_CACHE/platform-tools/adb" ] || need_pkgs+=("platform-tools")
  [ -f "$SDK_CACHE/platforms/android-${API_LEVEL}/source.properties" ] || need_pkgs+=("platforms;android-${API_LEVEL}")
  [ -f "$SDK_CACHE/system-images/android-${API_LEVEL}/google_apis/x86_64/source.properties" ] || need_pkgs+=("$SYS_IMG")

  if [ "${#need_pkgs[@]}" -gt 0 ]; then
    echo "Installing Android SDK packages into ${SDK_CACHE}: ${need_pkgs[*]}"
    sdkmanager --sdk_root="$SDK_CACHE" "${need_pkgs[@]}"
  fi
) 200>"$SDK_CACHE/.install.lock"

export ANDROID_SDK_ROOT="$SDK_CACHE"
export ANDROID_HOME="$SDK_CACHE"
export ANDROID_AVD_HOME="/tmp/avd"
export AVDMANAGER_OPTS="-Dcom.android.sdkmanager.toolsdir=${SDK_CACHE}/cmdline-tools/tools"
export PATH="$SDK_CACHE/emulator:$SDK_CACHE/platform-tools:$PATH"
mkdir -p "$ANDROID_AVD_HOME"

if [ ! -d "$ANDROID_AVD_HOME/${AVD_NAME}.avd" ]; then
  echo "Creating AVD ${AVD_NAME} (${SYS_IMG}, device=${EMULATOR_DEVICE})"
  echo "no" | avdmanager create avd --force \
    --name "$AVD_NAME" \
    --package "$SYS_IMG" \
    --device "$EMULATOR_DEVICE" \
    --path "$ANDROID_AVD_HOME/${AVD_NAME}.avd"
  cat >> "$ANDROID_AVD_HOME/${AVD_NAME}.avd/config.ini" <<EOF
hw.keyboard=yes
hw.gpu.enabled=yes
hw.gpu.mode=swiftshader_indirect
hw.ramSize=${EMULATOR_RAM_MB}
EOF
fi

# Emulator binds ADB on loopback 127.0.0.1:5555; forward on a dedicated container port so
# computer-use-android can connect over Docker DNS without port collision.
socat "TCP-LISTEN:${ADB_FORWARD_PORT},fork,reuseaddr" "TCP:127.0.0.1:5555" &
SOCAT_PID=$!
trap 'kill "$SOCAT_PID" 2>/dev/null || true' EXIT

exec "$SDK_CACHE/emulator/emulator" \
  -avd "$AVD_NAME" \
  -no-window \
  -no-audio \
  -no-boot-anim \
  -no-snapshot-save \
  -gpu swiftshader_indirect \
  -cores "$EMULATOR_CORES" \
  -memory "$EMULATOR_RAM_MB" \
  -ports 5554,5555
