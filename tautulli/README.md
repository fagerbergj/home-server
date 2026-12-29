# Tautulli

Plex streaming analytics: per-stream history, buffering events, transcode stats, bandwidth graphs, and user/library insights. Reads from the Plex API and logs; stores history in its own SQLite DB. Does not modify Plex or proxy media.

## Access

Tailnet-only — no NPM proxy host (see [../networking/setup.md](../networking/setup.md) Phase 7).

| | URL |
|---|-----|
| Web UI | `http://jason-server:8124` |

Port 8124 (8123 is taken by langfuse-clickhouse). First login: username `tautulli`, then Plex admin credentials.

## Plex Connection

Configured in `config/config.ini`:

- `pms_ip = 192.168.50.186`, `pms_port = 32400` — local Plex (host network). The container is on a bridge network, so `127.0.0.1` does not reach Plex; use the host IP.
- `pms_token` — currently Plex's own `PlexOnlineToken` from `Preferences.xml`. Local stats collection works with this. For Plex.tv cloud features (shared-server list, remote token refresh), generate a dedicated token via Settings > Plex Media Server > **Fetch New Token**.
- `pms_identifier` — Plex machine identifier, used to key Tautulli's data.

Note: the linuxserver image rewrites `config.ini` on shutdown. To change config, stop the container, edit the file (owned by `plex:plex-ro`; use a `docker run --rm -v .../config:/cfg alpine` helper if you lack write access), then start.

## Updating

```bash
cd ~/workspace/home-server/tautulli
docker compose pull && docker compose up -d
```

## Logs

```bash
docker compose logs -f tautulli
```
