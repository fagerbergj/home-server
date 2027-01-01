# Computer Use Runners

Stateful Playwright/Chromium and Android (KVM Emulator + ADB) sidecars for Quack's Computer Use extension.

## Access

Tailnet-only, bearer-token authenticated via `COMPUTER_USE_API_TOKEN`:

- **Browser (Playwright)**: `http://100.64.0.6:3010` (`http://computer-use:3010` inside `quack_default`)
- **Android (ADB)**: `http://100.64.0.6:3011` (`http://computer-use-android:3011` inside `quack_default`)

## Capabilities

- **Browser**: up to 4 concurrent isolated Chromium sessions (`desktop` 1280×800 and `mobile` 390×844 touch), console/page/network error capture, DOM/`<canvas>` bounding boxes, optional coordinate grid overlay.
- **Android**: two KVM-accelerated Android emulators (`budtmo/docker-android:base` + cached Google SDK system images) matching NightsOut's **targetSdk (`API 36`, Android 16, `device="target"`)** and **minSdk (`API 24`, Android 7.0, `device="min"`)**, controlled via ADB (`screencap`, `input tap/swipe/text/keyevent`, `uiautomator dump`, `logcat` error/crash capture), `sharp` JPEG/grid overlay, and APK installation via `apkUrl` or local `.apk` files in `/apks` (`computer-use-apks` volume).

## Updating

Managed by Komodo (`files_on_host: false`, no custom Docker build required); redeploy via Komodo or:

```bash
docker compose pull && docker compose up -d
```
