# Dudu Relay on bookprd (deployed 2026-12-10)

`ssh bookprd` is `root@1.12.232.173` (Tencent Cloud, Ubuntu 24.04, Docker 27 + Compose). The same host runs the audiobook production stack
(`/opt/audiobook`, its nginx container owns 80/443) and `frps`; Relay was added next to them and touches the audiobook stack in exactly two places
(below). Everything Relay needs is in `/opt/dudu-relay`.

## What is where

| Piece | Where |
| --- | --- |
| Container `dudu-relay` (image `dudu-relay:prebuilt`, from scratch, 65532:65532, read-only) | `/opt/dudu-relay/docker-compose.yml`, joins the external network `audiobook-net`, publishes **no** host port |
| Data (SQLite: bans, monthly traffic) | `/opt/dudu-relay/data` (owned by 65532) |
| nginx server block for `dudu-relay.nature-lang.cn` and `*.dudu-relay.nature-lang.cn` | appended to `/opt/audiobook/docker/nginx/bookapi.conf` between `# BEGIN DUDU RELAY` and `# END DUDU RELAY` (the copy: `nginx-dudu-relay.conf`). Backup of the file before the change: `bookapi.conf.bak-before-dudu-relay-20261210003543` next to it |
| Certificate (Let's Encrypt, `dudu-relay.nature-lang.cn` + `*.dudu-relay.nature-lang.cn`, ECDSA, 90 days) | made and **renewed automatically** by certbot in `/opt/dudu-relay/certbot` (DNS-01 through acme-dns, below); copied to `/opt/audiobook/docker/certbot/conf/dudu-relay/` (outside certbot's `live/` and `renewal/`, so the audiobook certbot cron ignores it) |
| DNS (Vercel, zone `nature-lang.cn`) | `A dudu-relay → 1.12.232.173`, `A *.dudu-relay → 1.12.232.173`, and `CNAME _acme-challenge.dudu-relay → bebe09a8-8ed7-459d-9d5b-1fb37fa7ecd9.auth.acme-dns.io` (TTL 60) |

The audiobook nginx is a **single-file bind mount** (`bookapi.conf` → `/etc/nginx/conf.d/default.conf`): edit it in place (`cat new > bookapi.conf`), never `mv` a new file over
it (the container would keep the old inode). Test first: `docker exec audiobook-nginx nginx -t`, then `docker exec audiobook-nginx nginx -s reload`.

The upstream in the nginx block is a variable (`set $dudu_relay_upstream http://dudu-relay:8080`), like the other upstreams there, so nginx starts and reloads even when the
Relay container is down.

## Why the image is built from scratch

The server cannot reach Docker Hub except through Tencent's mirror, nor gcr.io (`relay/Dockerfile` uses `golang` and `gcr.io/distroless`), nor the Go proxy. The binary is built
elsewhere and the image is `FROM scratch`. The running image checked on 2026-12-10 still accepts open registration.

```sh
cd relay && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /tmp/dudu-relay ./cmd/dudu-relay
scp /tmp/dudu-relay deploy/bookprd/{Dockerfile.prebuilt,docker-compose.yml} bookprd:/opt/dudu-relay/
ssh bookprd 'cd /opt/dudu-relay && docker compose build'
```

For the first switch to the enrollment-capable image, distribute the matching desktop package, back up the production database, and provision its release batch before running
`docker compose up -d` in `/opt/dudu-relay`. An empty batch table rejects every first enrollment. [Publishing and admitting desktop releases](../../README.md#publishing-and-admitting-desktop-releases)

(`relay/Dockerfile` itself has not been built anywhere yet.) Admin commands run inside the container: `docker exec dudu-relay /dudu-relay stats` (also `ban-host`, `ban-ip`,
`list-bans`, `quota`).

The full-access allowlist is read on startup. Set `RELAY_IMAGE_HOSTS` in `/opt/dudu-relay/.env` to the
comma-separated computer IDs or exact computer subdomains and recreate the Relay container with the new binary and Compose
file. With an empty value, the public service keeps its text policy for every computer. Updating the
allowlist can briefly reconnect computers, since the policy is sent during tunnel registration.

## Traffic by computer

`docker exec dudu-relay /dudu-relay stats` lists the ten computers with the most metered bytes this UTC month. To see every computer with traffic or look up a full ID from Desktop, run the read-only report from the repository root. It uses Python's SQLite module on bookprd and works with the currently deployed Relay.

```sh
ssh bookprd python3 - < relay/deploy/bookprd/host-traffic.py
ssh bookprd python3 - --sample 60 < relay/deploy/bookprd/host-traffic.py
ssh bookprd python3 - --host abcdefghijklmnop --sample 60 < relay/deploy/bookprd/host-traffic.py
```

Replace the example ID with the one you copied. The first command lists monthly totals. The second ranks computers by bytes added over the **next** 60 seconds. The third samples just one ID. The average in Kbit/s is the change in bytes × 8 divided by elapsed seconds and 1,000. SQLite receives new counts every 30 seconds. A longer sample smooths out the timing of those writes.

Both directions count toward the displayed total. The 256 Kbit/s limit applies to each direction separately. The meter counts request and response bodies, excluding headers, TLS and tunnel control traffic. The database keeps monthly totals. It cannot reconstruct past per-minute rates.

To investigate a computer's completed requests, run the following on bookprd with the ID from Desktop. The current text logs record bytes from phone to computer (`in`), bytes from computer to phone (`out`), HTTP status and duration in milliseconds.

```sh
id=abcdefghijklmnop
label=$(printf %s "$id" | sha256sum | cut -c1-8)
docker logs --since 1h dudu-relay 2>&1 | grep -F "msg=request host=$label "
```

Docker rotates the log at 20 MB and retains up to seven files for the container. A log label is only the first eight hexadecimal digits of a hash and may match multiple IDs. The SQLite report uses the full ID for attribution.

## The certificate and its automatic renewal

A wildcard certificate can only be signed with DNS-01 (bookapi's webroot/HTTP-01 renewal cannot do it), and this server cannot reach Vercel's API (`api.vercel.com`
times out from there), so the challenge is answered by **acme-dns** (https://github.com/joohoi/acme-dns, the public instance `auth.acme-dns.io`; the owner approved
using it on 2026-12-10):

- Once, in Vercel: `CNAME _acme-challenge.dudu-relay → <account>.auth.acme-dns.io`. Let's Encrypt follows it and reads the TXT value from acme-dns.
- Once, on the server: `python3 /opt/dudu-relay/hooks/acme-dns-register.py 1.12.232.173/32` made the acme-dns account (credentials in `/opt/dudu-relay/hooks/acme-dns.json`, mode 600;
  it can set the TXT of that one name and only from this server's address) and prints the CNAME target.
- certbot (the same `certbot/certbot` image the audiobook stack uses, its own config directory `/opt/dudu-relay/certbot`, no contact e-mail) runs the manual plugin with
  `--manual-auth-hook "python3 /hooks/acme-dns-auth.py"`, which writes the token into acme-dns. The first signing, redone through acme-dns to prove the whole path:

```sh
docker run --rm -v /opt/dudu-relay/certbot:/etc/letsencrypt -v /opt/dudu-relay/hooks:/hooks certbot/certbot certonly --non-interactive --agree-tos \
  --register-unsafely-without-email --manual --preferred-challenges dns --manual-auth-hook "python3 /hooks/acme-dns-auth.py" \
  --cert-name dudu-relay.nature-lang.cn -d dudu-relay.nature-lang.cn -d '*.dudu-relay.nature-lang.cn' --force-renewal
```

- Every day at 04:17 root's crontab runs `/opt/dudu-relay/renew.sh >> /var/log/dudu-relay-renew.log` (`certbot renew --cert-name dudu-relay.nature-lang.cn`, which renews when
  fewer than 30 days are left, then `install-cert.sh`: copy the files if they changed, `nginx -t`, reload; if nginx rejects the new files the old ones are put back). The
  audiobook stack's own cron (03:00, `renew --webroot` for *its* certificates and its nginx reload) is separate and unaffected. The crontab before this job was added is
  in `/opt/dudu-relay/crontab.before-renew-job`.
- Check: `docker run --rm -v /opt/dudu-relay/certbot:/etc/letsencrypt certbot/certbot certificates` (expiry), `tail /var/log/dudu-relay-renew.log`.
- If acme-dns is ever down when a renewal is due, certbot fails and tries again the next day (there are 30 days). If it is gone for good, sign by hand once
  (`hooks/manual-auth.sh`: it writes the tokens to `hooks/tokens.txt` and waits for one line in `hooks/go` per TXT record added in the Vercel panel, as was done on 2026-12-10 for the
  first certificate; the CNAME has to be taken out while TXT records are there) or move the challenge to another provider.
- Trust: whoever runs the acme-dns target can answer challenges for `dudu-relay.nature-lang.cn` and `*.dudu-relay…` and so obtain certificates for those names; it reaches no
  other name of `nature-lang.cn`.

## Rolling back

1. nginx: `cd /opt/audiobook/docker/nginx && cat bookapi.conf.bak-before-dudu-relay-20261210003543 > bookapi.conf` (in place, see above), then `nginx -t` and reload.
2. `cd /opt/dudu-relay && docker compose down` (the data stays in `data/`).
3. Vercel: delete the two A records and the CNAME. `crontab /opt/dudu-relay/crontab.before-renew-job` restores root's crontab. Nothing else on the server was changed.

## Leftovers (harmless)

`/opt/dudu-relay/bin/lego` (an unused 68 MB binary from a first plan), the empty `/opt/dudu-relay/lego`, `/opt/dudu-relay/certbot.log`, `hooks/tokens.txt`, `hooks/go`,
`/tmp/bookapi.conf.candidate`.
