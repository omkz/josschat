# TURN configuration

## TURN relay and Privacy mode

Local development on one machine or one network works with STUN only (`JOSSCHAT_STUN_URLS`). Connections between different networks often need a TURN relay, and Privacy mode (relay only, so the partner does not see your IP address) always needs one.

The API issues time-limited TURN REST credentials. With coturn, configure:

```text
use-auth-secret
static-auth-secret=<the same value as JOSSCHAT_TURN_SHARED_SECRET>
```

Then set `JOSSCHAT_TURN_URLS` (comma-separated `turn:` or `turns:` URLs, optional `?transport=udp|tcp`) and `JOSSCHAT_TURN_SHARED_SECRET` (at least 16 characters) in `.env`. The shared secret stays on the server. The browser receives only short-lived usernames and credentials derived from it.

Without TURN configured, Privacy mode refuses to start a search with "Privacy mode needs a relay server, which is unavailable". It never falls back to a direct connection. Running and hosting a TURN server is outside this repository.

### Cloudflare TURN

Alternatively, configure `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_KEY_API_TOKEN` on the API server. Set both or neither, and do not configure coturn at the same time. Keep the credentials server-side. See [the Render deployment guide](render-deployment.md) and [the environment template](../.env.example).
