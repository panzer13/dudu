#!/bin/sh
# Copies the Relay certificate to where the audiobook nginx reads it (/etc/letsencrypt/dudu-relay/ there) when it differs from what is there, then tests the config
# and reloads nginx. If nginx does not accept the new files the old ones are put back and nothing is reloaded. The other services' certificates are the audiobook
# certbot's and are not touched.
set -eu
live=/opt/dudu-relay/certbot/live/dudu-relay.nature-lang.cn
target=/opt/audiobook/docker/certbot/conf/dudu-relay
mkdir -p "$target"
if cmp -s "$live/fullchain.pem" "$target/fullchain.pem" && cmp -s "$live/privkey.pem" "$target/privkey.pem"; then exit 0; fi
cp -p "$target/fullchain.pem" "$target/fullchain.pem.prev"
cp -p "$target/privkey.pem" "$target/privkey.pem.prev"
cp "$live/fullchain.pem" "$target/fullchain.pem.new"
cp "$live/privkey.pem" "$target/privkey.pem.new"
chmod 600 "$target/privkey.pem.new"
mv "$target/fullchain.pem.new" "$target/fullchain.pem"
mv "$target/privkey.pem.new" "$target/privkey.pem"
if docker exec audiobook-nginx nginx -t; then
  docker exec audiobook-nginx nginx -s reload
  echo "dudu-relay certificate installed $(date -u +%FT%TZ)"
else
  cp -p "$target/fullchain.pem.prev" "$target/fullchain.pem"
  cp -p "$target/privkey.pem.prev" "$target/privkey.pem"
  echo "nginx did not accept the new dudu-relay certificate; the previous one was put back" >&2
  exit 1
fi
