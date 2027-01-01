# AdGuard Home

Network-wide DNS ad blocker. Blocks ads and trackers at the DNS level for all devices on the network — no client-side setup required.

Admin UI at: `http://192.168.50.186:3003` (internal only)

## Notes

- **DNS:** runs on port 53. The router's DHCP and WAN DNS both point only at `192.168.50.186`, and Headscale makes it the tailnet's resolver, so every device on either network is filtered.
- **Upstreams:** parallel IP-literal encrypted upstreams (`https://1.1.1.1/dns-query`, `https://1.0.0.1/dns-query`, `tls://8.8.8.8`, `tls://9.9.9.10`) with IPv4-only bootstrap (`1.1.1.1`, `8.8.8.8`, `9.9.9.10`) — avoids Quad9 DoH HTTP/2 idle `unexpected EOF` stalls and unreachable IPv6 bootstrap inside the IPv4-only Docker bridge. Cache is tuned to 64 MB with optimistic caching and a 300s minimum/blocked TTL.
- **Blocklists:** core low-false-positive set (`HaGeZi's Pro`, `HaGeZi's Allowlist Referral`, `AdGuard DNS filter`, `OISD Big`, popup/push/Smart-TV/Apple/Samsung/Windows tracker lists). Redundant subsets (`HaGeZi Normal`, `OISD Small`) and false-positive-heavy lists (`1Hosts Xtra`/`Lite`, `Steven Black`) are disabled.
- **Custom allowlist rules:** includes surgical exceptions for Sleeper Fantasy dependencies (`sleeper.app`, `sleeper.com`, `sleepercdn.com`, `api.radar.io` geolocation, `sdk.iad-05.braze.com`, `nexus-websocket-a.intercom.io`, `o34317.ingest.sentry.io`, `pfdeak-*.appsflyersdk.com`) and `mcp.exa.ai`.
- **Web UI:** configure blocklists and inspect query logs at the admin URL above.
