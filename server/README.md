# Xrra relay server

Serves the web build (device page at `/`, host page at `/host`) and the relay WebSocket at `/api/ws`. The relay only
introduces the computer and the device to each other; video goes directly between them. Behind anything but your own
LAN, use https: browsers only allow screen capture there.

## Run

**Node 22+**, from the repository root:

    npm install
    npm run serve          # builds the web app and the server, listens on :8080

**Docker:**

    docker build -t xrra .
    docker run -p 8080:8080 xrra

Terminate TLS in a reverse proxy that passes WebSocket upgrades, keeps the `Host` header and sets `X-Forwarded-For`
and `X-Forwarded-Proto`; then set `TRUST_PROXY=1`.

**Vercel:** import the repository with the root directory left at the top; `vercel.json` does the rest (Fluid compute
must be on). **Set `REDIS_URL`** (any Redis, `redis://` or `rediss://`). Without it the computer and the device may
land on different function instances and never see each other; `GET /api/ws` then says so, as do the logs. Vercel
closes each socket after `maxDuration` (300 s); the clients reconnect by themselves and video is not interrupted.

## Environment

| Variable      | Default         | Meaning                                                                           |
| ------------- | --------------- | --------------------------------------------------------------------------------- |
| `PORT`        | `8080`          | Listening port                                                                    |
| `HOST`        | all interfaces  | Listening address                                                                 |
| `REDIS_URL`   | none            | Shares rooms and codes between several instances                                  |
| `TRUST_PROXY` | off             | `1` or `true`: exactly one reverse proxy in front; believe its forwarding headers |
| `WEB_DIR`     | `apps/web/dist` | The built web app (`/app/web` in Docker)                                          |

`/healthz` answers 200 while the process is up; with Redis it also reports `"redis": true|false`. While Redis is down
new connections are closed (code 1013) and clients retry. Each client address may hold 32 sockets.

## Privacy

The relay sees sealed envelopes it cannot open, room ids (and the short pairing codes), and IP addresses. It never sees
screen content or input, and it writes none of this to disk or logs. With Redis, envelopes, room ids and codes pass
through your Redis; codes expire within a minute of the host leaving. Hosting providers keep their own access logs.
