# Computer Use Runner

Stateful Playwright/Chromium sidecar for Quack's Computer Use extension (starting with browser game playtesting against `games_default`).

## Access

Tailnet-only on `http://100.64.0.6:3010` (and `http://computer-use:3010` inside `quack_default`), bearer-token authenticated via `COMPUTER_USE_API_TOKEN`.

## Capabilities

- Up to 4 concurrent isolated browser sessions (supports multiplayer games like 2-player Blackjack)
- Desktop (`1280x800`) and mobile touch (`390x844`) viewports
- Pixel-coordinate actions (`click`, `double_click`, `right_click`, `move`, `pointer_down`, `pointer_up`, `drag`, `hold`, `scroll`, `type`, `press`, `key_hold`, `wait`, `navigate`, `reload`)
- Optional translucent pixel coordinate grid overlay on screenshots
- Automatic capture of console logs, `pageerror`, and HTTP/network failures
- 15-minute idle session reaper and `1 GiB` `/dev/shm` allocation for canvas/WebGL stability

## Updating

Managed by Komodo (`run_build: true`); rebuild via Komodo or:

```bash
docker compose build --pull && docker compose up -d
```
