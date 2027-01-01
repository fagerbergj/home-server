# GlitchTip

Self-hosted [GlitchTip](https://glitchtip.com) v7 — lightweight, Sentry SDK and `/api/0/` REST API compatible error tracking for homelab services (starting with `quack-v1`).

## Access

Tailnet-only, matching Langfuse and Grafana: `http://jason-server:3009` (`http://100.64.0.6:3009`).

Open user registration is disabled (`ENABLE_USER_REGISTRATION=false`). Create or reset admin accounts via Django management commands:

```bash
docker exec -it glitchtip python manage.py createsuperuser
```

## Architecture

GlitchTip 7 runs as a single ASGI + background task process (`glitchtip/glitchtip:7`) alongside Postgres 17 and Valkey 8:

| Service | Storage | Notes |
|---|---|---|
| `glitchtip` | `glitchtip-uploads` named volume | Runs migrations (`init_database`) on startup; `GLITCHTIP_ALLOW_PRIVATE_IPS=true` so alert webhooks can POST to `quack-v1`. |
| `glitchtip-postgres` | `./data/postgres` (root NVMe) | `max_locks_per_transaction=512` for partitioned event tables. |
| `glitchtip-valkey` | In-memory | Cache and task broker. |

## Internal access

Other stacks (such as `quack`) join the `glitchtip_default` network to reach `http://glitchtip:8000` directly for Sentry DSN ingest, `/api/0/` queries, and alert webhooks without hairpinning through the host.

## Updating

```bash
docker compose pull && docker compose up -d
```
