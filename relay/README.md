# Dudu Relay

A public server that lets a phone reach a computer behind a router. The computer's Dudu plugin dials
out to Relay and keeps that connection open; the phone talks to `https://<hostId>.dudu-relay.nature-lang.cn`;
Relay forwards the phone's requests down the computer's connection. The computer pairs the phone and
checks its device token. Relay verifies ownership of each computer's tunnel identity and checks request
paths, credential shape, quotas and bans. A new computer must also answer a one-time challenge
using an open release batch. The official desktop package includes the native component that
answers it. After enrollment the computer reconnects with its own Ed25519 key.

The design is `docs/relay.md` (Chinese); this file is the operator's guide. Everything here is plain
HTTP behind **nginx, which terminates TLS** (see below). Relay never touches certificates.

```
phone ──HTTPS──▶ nginx ──HTTP──▶ dudu-relay ◀── Upgrade: dudu-tunnel ── computer (plugin)
                                      │  HTTP/2, reversed: Relay is the client, the computer the server
                                      └── requests go down the computer's own connection
```

**Deployed:** `https://dudu-relay.nature-lang.cn` moved to the `dudu` server on 2026-12-12.
See the [current deployment and renewal](deploy/dudu/README.md) and the [original bookprd deployment](deploy/bookprd/README.md).

## Run it

```sh
cd relay
go run ./cmd/dudu-relay                  # serves; configuration is environment variables only
# or
go build -o dudu-relay ./cmd/dudu-relay && ./dudu-relay
```

With no environment it listens on `127.0.0.1:8080` (public side, plain HTTP), `127.0.0.1:8081` (admin
side) and keeps its SQLite file in `./data` (created on first start; needs no root). The root domain is
`dudu-relay.nature-lang.cn`, so for a local run a phone request is made by sending
`Host: <hostId>.dudu-relay.nature-lang.cn` to port 8080 (a computer may register with any Host that is
not a `<hostId>.<domain>`, so `http://127.0.0.1:8080/v1/tunnel` works as is).

```sh
go vet ./... && go test -race ./...      # a few seconds
CGO_ENABLED=0 go build ./...             # the binary is pure Go (modernc.org/sqlite)
```

## Configuration

Every setting is an environment variable with a default. Sizes accept `B`, `KB/MB/GB/TB` (powers of
ten) and `KiB/MiB/GiB/TiB` (powers of two); speeds accept `Kbit`/`Mbit` (bits per second; `0` means no
limit); durations are Go durations (`90s`, `10m`, `1h`). A value that does not parse stops the start.

| Variable | Default | Meaning |
| --- | --- | --- |
| `RELAY_LISTEN` | `127.0.0.1:8080` | public listener, plain HTTP/1.1 (nginx connects here) |
| `RELAY_ADMIN` | `127.0.0.1:8081` | admin listener (`/metrics`, `/healthz`); empty turns it off. No authentication: keep it on loopback |
| `RELAY_DOMAIN` | `dudu-relay.nature-lang.cn` | root domain; computers are `<hostId>.<domain>` |
| `RELAY_MODE` | `text` | `text`: text only (no pictures, video, files, DSH web pages; size caps on RPC). `full`: lifts that |
| `RELAY_IMAGE_HOSTS` | empty | Computer IDs or exact computer hostnames with full transfers and no bandwidth or monthly quota limits |
| `RELAY_ENROLLMENT` | `required` | Require a registered release batch for first enrollment. `legacy` preserves signed registrations from earlier clients and keeps the per-source registration limits |
| `RELAY_DATA` | `./data` | directory of the SQLite file (the Docker image sets `/data`) |
| `RELAY_TRUSTED_PROXIES` | loopback, `10/8`, `172.16/12`, `192.168/16`, `fc00::/7` | peers whose `X-Forwarded-For` is believed (comma separated CIDRs) |
| `RELAY_LOG_LEVEL` / `RELAY_LOG_FORMAT` | `info` / `text` | `debug`…`error`; `text` or `json`. Logs go to stderr |
| `RELAY_RATE_GLOBAL` | `2Mbit` | speed of the whole service, per direction |
| `RELAY_RATE_HOST` | `256Kbit` | sustained speed shared by all phones and requests to one computer subdomain, per direction |
| `RELAY_RATE_PHONE` | `256Kbit` | speed of one phone (a hash of its Bearer token, in memory only), per direction |
| `RELAY_BURST_GLOBAL` / `_HOST` / `_PHONE` | `256KiB` / `1MiB` / `128KiB` | how much may go at once before the speed limit bites (at least 32 KiB) |
| `RELAY_QUOTA_GLOBAL` | `250GB` | traffic of the whole service per UTC month, both directions; used up: `429 QUOTA` |
| `RELAY_QUOTA_HOST` | `5GB` | traffic of one computer per month (change one with `quota`, below) |
| `RELAY_MAX_COMPUTERS` | `2000` | computers online |
| `RELAY_MAX_PER_IP` | `5` | computers online from one source (an IPv6 source is its /64) |
| `RELAY_NEW_PER_HOUR` | `10` | distinct new computer keys presenting valid batch proofs per source in a rolling hour (IPv6 /64). Enrolled computers skip this gate on reconnect |
| `RELAY_HOST_CONCURRENT` | `64` | requests in flight per computer |
| `RELAY_HOST_TRANSFERS` | `4` | of which large ones (anything under `/api/v1/file/`) |
| `RELAY_BAN_AFTER` / `RELAY_BAN_WINDOW` / `RELAY_BAN_FOR` | `20` / `10m` / `1h` | a source whose forwarded requests the computer answers `401` that often in that window is banned |
| `RELAY_SHAPE_PER_MINUTE` | `60` | requests with a bad credential shape one source may send (burst 30); beyond: `429` |
| `RELAY_ANON_PER_MINUTE` | `600` | requests with no token (the probe, a video ticket) one source may send (burst 50) |
| `RELAY_TUNNEL_PER_MINUTE` | `60` | registration attempts one source may make (burst 30) |
| `RELAY_IDLE_TIMEOUT` | `2m` | a request with no data either way for this long is cut |
| `RELAY_MAX_BODY` | `128MiB` | largest request body (the plugin's `MAX_REQUEST_BYTES`) |
| `RELAY_TEXT_REQUEST_MAX` / `RELAY_TEXT_RESPONSE_MAX` | `1MiB` / `4MiB` | text mode: caps on `/api/v1/request` |
| `RELAY_PING_EVERY` / `RELAY_PING_TIMEOUT` | `15s` / `10s` | liveness: a ping this often, a computer that does not answer within the timeout is dropped |

Paste the 16-character ID from the Relay row in Desktop or either phone app into
`RELAY_IMAGE_HOSTS`. Existing complete computer hostnames under `RELAY_DOMAIN` also work.
Separate entries with commas and restart Relay to apply changes. Each listed computer’s
authenticated tunnel advertises `full`. It carries all supported attachments, including video playback,
file uploads and authenticated pages. Relay records the bytes for each computer and the service total.
Listed computers are exempt from bandwidth limits, monthly quotas and Relay’s general body-size
limit. Pairing, page sessions, bans, source request throttling, concurrency and idle timeouts still apply.

## What Relay does with a request

For `https://<hostId>.<domain>/…` (anything else is `404`), in this order:

1. **Path.** Only `/api/v1/…`, `/web/open` and `/ui/…`; everything else is `404`. Spellings the
   plugin's URL parser would read differently (dot segments, encoded dots and slashes, backslashes,
   empty segments) are `404` too, so a path cannot slip past a gate by being written oddly.
2. **Credential shape.** Only the shape; whether a token is real is the plugin's to say.

   | Path | Needs |
   | --- | --- |
   | `POST /api/v1/probe` | nothing; body ≤ 4 KB; the answer must be JSON |
   | `GET`/`HEAD /api/v1/file/video/stream/<ticket>` | the 43-character ticket in the path; the answer must be `video/*` or `image/*` (not SVG), or one of the plugin's own JSON refusals |
   | other `/api/v1/…`, `/web/open` | exactly one `Authorization: Bearer <43 characters of A-Za-z0-9_->` |
   | `/ui/…` | exactly one cookie `dudu_ui=<43 characters>` |

   A bad shape is `401 RELAY_AUTH` and is not forwarded (a source sending many is `429`).
3. **Text mode.** Unlisted computers on the public service cannot serve `/web/open`, `/ui/…`
   or `/api/v1/file/…`. Text-mode RPCs are limited to 1 MiB in and 4 MiB out.
4. **The computer.** None, or offline, is `503 HOST_OFFLINE` with `Retry-After: 5` (Relay does not say
   which). Then the applicable monthly quota (`429 QUOTA`) and its requests in flight (`429 BUSY`).
5. **Forward.** Hop-by-hop headers and anything that says who is behind Relay (`X-Forwarded-*`,
   `Forwarded`, `X-Real-IP`, `X-Dudu-Relay*`) are dropped; the phone's `Host` becomes the HTTP/2
   `:authority`; the answer's `Set-Cookie` loses its `Domain` attribute (so one computer cannot plant
   cookies on its siblings or the whole domain), and `X-Content-Type-Options: nosniff` is added. A
   phone that gives up cancels the HTTP/2 stream at the computer. Nothing is buffered whole: bodies
   stream in both directions (a 128 MiB upload peaks at a few MiB of memory), the speed limits
   slow transfers rather than failing them, and a computer that sends faster than a phone reads is
   held back by HTTP/2 flow control (256 KiB per stream).

Errors Relay makes itself are `{"ok":false,"error":{"code":"…","message":"…"}}`, the same shape as the
plugin's own: `RELAY_AUTH` 401, `BANNED` 403, `TEXT_ONLY` 403, `NOT_FOUND` 404, `METHOD_NOT_ALLOWED` 405,
`TOO_LARGE` 413, `QUOTA`/`BUSY`/`RATE_LIMITED` 429, `UPSTREAM` 502, `HOST_OFFLINE` 503, `TIMEOUT` 504.

A source that makes computers answer `401` too often (`RELAY_BAN_AFTER`) is banned (`403 BANNED`) for
`RELAY_BAN_FOR`. Behind carrier-grade NAT one source can be many phones: that is a known cost.

## nginx

nginx is already on 443 on the server, so Relay listens on the host's loopback only. One `server`
block, with a certificate that covers both names (below):

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      '';                       # ordinary requests: no Connection header, keep-alive to Relay
}

upstream dudu_relay {
    server 127.0.0.1:8080;
    keepalive 32;
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name dudu-relay.nature-lang.cn *.dudu-relay.nature-lang.cn;

    ssl_certificate     /etc/letsencrypt/live/dudu-relay.nature-lang.cn/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dudu-relay.nature-lang.cn/privkey.pem;

    client_max_body_size 0;           # Relay applies body limits per route and computer

    location / {
        proxy_pass http://dudu_relay; # no URI part: the request target goes through exactly as it came
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;           # the computers' connection upgrade
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;              # long polls and video stream through
        proxy_request_buffering off;      # uploads are not spooled to disk
        proxy_connect_timeout 5s;
        proxy_read_timeout 1h;            # a computer's connection is silent between pings
        proxy_send_timeout 1h;
    }
}
```

Points that matter: `Upgrade`/`Connection` pass through (that is how a computer registers),
`proxy_buffering` and `proxy_request_buffering` are off, the timeouts are long, and
`X-Forwarded-For` is set (Relay believes it only from the trusted proxies above). Do not put a URI
after `proxy_pass` (nginx would then rewrite the path). Do not publish port 8080 beyond the host.

## DNS and certificate

The zone `nature-lang.cn` is on Vercel DNS and has a wildcard record that sends every unlisted
subdomain to Vercel. Two more specific records beat it:

```
dudu-relay.nature-lang.cn.     A  <the server's IPv4>
*.dudu-relay.nature-lang.cn.   A  <the server's IPv4>
```
(and `AAAA` for both if the server has IPv6).

The certificate must cover `dudu-relay.nature-lang.cn` and `*.dudu-relay.nature-lang.cn`. A wildcard
needs the DNS-01 challenge, i.e. an ACME client that can write TXT records in Vercel DNS (it has an
API); pick one (certbot, lego, acme.sh), check it can do that before relying on it, renew
automatically and reload nginx on renewal.

## Docker

```sh
docker compose up -d --build
docker compose logs -f relay
docker compose exec relay /dudu-relay stats
```

The image is multi-stage (`CGO_ENABLED=0`, final `gcr.io/distroless/static:nonroot`), runs as uid 65532
with `/data` as a volume, and has a `HEALTHCHECK` that runs `dudu-relay healthcheck`. The compose file
publishes 8080 and 8081 on `127.0.0.1` only. Logs are rotated by Docker (20 MB × 7 files).

## Admin

The same binary, on the same database. A running Relay notices changes within 5 seconds (a banned
computer's connection is dropped then). In Docker: `docker compose exec relay /dudu-relay <command>`.

```
dudu-relay add-batch <version> <new-per-hour>   read the derived batch key (64 hex digits) from stdin
dudu-relay list-batches                         show hourly limit, enrollments in the last hour and total per batch
dudu-relay batch-limit <version> <new-per-hour> change the rolling hourly cap immediately; 0 closes new enrollment
dudu-relay ban-host <hostId> [duration]     refuse a computer and drop it (no duration: until removed)
dudu-relay unban-host <hostId>
dudu-relay ban-ip <address> [duration]      an IPv6 address bans its whole /64
dudu-relay unban-ip <address>
dudu-relay list-bans
dudu-relay quota <hostId> <size|default>    one computer's monthly quota, e.g. 20GB
dudu-relay stats                            this month's traffic (written every 30 s), the biggest computers
```

`http://127.0.0.1:8081/metrics` is JSON counters (computers online, requests by status, bytes each
way, refusals by kind, bans, month's traffic against the quota); no request content, no addresses.
The `computers` counters distinguish enrollment refusals by source and batch. They report the number of sources and the largest number of distinct new keys one source presented with valid proofs within its allowance during the last hour. These source measurements reset on process restart. Batch admissions and limits survive restarts.

## Publishing and admitting desktop releases

The batch ID is the desktop plugin version (for example `0.5.0`). Keep a randomly generated
32-byte publishing seed outside the repository. Supply its 64 hexadecimal digits as the repository
Actions secret `DUDU_RELAY_RELEASE_SEED`. Retain a protected copy for provisioning. The tag build
requires it and derives a distinct HMAC key for each version. The package includes executables
for macOS, Windows and Linux on x64 and arm64. The build checks the proof from the npm-installed
executable for the build machine. Manual CI builds use a disposable seed.

On the publisher's machine, point `SEED_FILE` at that private file. The following example permits
500 new computers per rolling hour for this version. Set the limit for the expected rollout.
The publisher derives the batch key locally and passes only that key to the admin command.

```sh
node scripts/build-relay-enrollment.mjs batch-key 0.5.0 < "$SEED_FILE" |
  ssh bookprd 'cd /opt/dudu-relay && docker compose run --rm --no-deps -T relay add-batch 0.5.0 500'
```

For the first cutover, distribute the enrollment-capable desktop package first. It can connect
to the previous Relay. Back up the database, build the new server image, provision its batch with
the one-off command above against the shared data volume, then switch the running container to
that image. Only the new server enforces enrollment. A computer that connected to the previous
server must complete the challenge once with a capable plugin, using its existing computer key.
Old traffic records and the full-access allowlist grant no enrollment. With an empty batch table the
new server denies all first enrollments. A source build without a release helper can reconnect
with an already enrolled key. For self-hosted first enrollment, build a matching plugin with
`DUDU_RELAY_RELEASE_SEED` and `DUDU_RELAY_BUILD_ORIGIN` set to the self-hosted HTTPS origin
for the latter, and point the plugin's `relay.json` server at that origin.

To respond to abuse, inspect `stats` for traffic by host and `list-batches` for registration
volume. `batch-limit 0.5.0 0` immediately stops that batch admitting new keys, including pending
challenges. Previously enrolled computers can still reconnect. `ban-host <hostId>` disconnects
one identity and refuses its future connections. A copied official executable can answer new
challenges while its batch remains open. A person who replaces their computer key must enroll
again. Rolling back to a server from before enrollment reopens registration.

## Data, logs, privacy

- The database (`relay.db`) holds batch verification keys and limits, each enrolled computer's
  public key, hostId, batch and enrollment time, bans, quota overrides and monthly traffic.
  Keep the data directory and backups accessible only to the Relay operator and service account.
  To back it up, copy the directory with Relay stopped or use `sqlite3 relay.db ".backup backup.db"`.
  Restore it on migration so registered computers, including those from closed batches, can reconnect.
- Logs are counts only: a short hash of the hostId, the kind of path (`api`, `probe`, `ui`…), the status,
  bytes each way and the time taken, and, when the computer names the call it answered in `X-Dudu-Rpc`, that name (`rpc=session.list`; only a name of the shape `[a-z][a-z0-9._-]{0,47}` is taken, and the
  header is not passed on to the phone). Never a path, a query, any other header, a body, a token or an address.
  Addresses live in memory for limits and in the ban list when banned. Compose rotates logs by size (up to seven 20 MB files).
- Monthly metered bytes are keyed by full hostId. Administrators on bookprd can look up any ID and sample its average payload bandwidth.
  [Traffic by computer](deploy/bookprd/README.md#traffic-by-computer)
- Relay terminates nothing cryptographic itself, but nginx does: Relay and nginx see the traffic in
  the clear, tokens included, like any reverse proxy.

## Protocol notes for client implementers

`POST /v1/tunnel` on the root host, with `Connection: Upgrade`, `Upgrade: dudu-tunnel` and
`Authorization: Dudu-Relay v=1,pub=…,ts=…,id=…,sig=…` (base64url without padding; `sig` is Ed25519 over
`dudu-relay-v1\nPOST\n/v1/tunnel\n<ts>\n<id>`; `|now − ts| ≤ 60 s`; `id` unused in the last 10 minutes).
An unknown public key gets `401` with `X-Dudu-Relay-Challenge` (40 bytes, base64url, valid for
60 seconds and bound to that key and server process). The desktop retries once with a signature
over the ID `enroll.<challenge>`, its batch in `X-Dudu-Relay-Batch` and its proof in
`X-Dudu-Relay-Proof`. The proof is base64url HMAC-SHA256 with the derived batch key over the
UTF-8 lines `dudu-relay-enroll-v1`, batch, base64url public key and challenge, separated by LF
with no final LF. The server persists the full public key after checking the proof and both
registration limits. Subsequent connections use the ordinary signed request.
`101` carries `X-Dudu-Relay-Host` and `X-Dudu-Relay-Mode`; then the socket speaks HTTP/2 with Relay as
the client and the computer as the server (no TLS, no `h2c` upgrade: the client preface follows the
101 at once). A known answer, made with Node's `crypto.sign` and checked by the tests: seed `00 01 … 1f`
gives `pub=A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg`, hostId `kzdvvj2umnduyauf`, and for
`ts=1800000000`, `id=AAAAAAAAAAAAAAAAAAAAAA` the header in `internal/tunnel/endpoint_test.go`.

A `full` handshake enables the ordinary native API and authenticated page routes. The phone’s
`ready` omits the `textOnly` restriction. Desktop still understands older relays that explicitly
advertise `images`. Unknown or absent modes select text-only access.

Things found by running Node 24's `http2` server on the upgraded socket:
- The first bytes of the HTTP/2 preface arrive together with the 101: Node gives them as `head` in the
  `upgrade` event. They must be pushed back (`socket.unshift(head)`) before the socket is handed to the
  HTTP/2 server, or the connection never starts.
- `101` means Relay can already send requests: the connection is registered before the 101 goes out.
- In the compat API `req.headers.host` is `undefined` on HTTP/2; the phone's Host is `req.authority`
  (`:authority`). Code that reads `Host` (the plugin's same-origin check does) must take it from there.
- A request that gets cancelled is seen as `aborted`/`close` on the request, with no further data.
