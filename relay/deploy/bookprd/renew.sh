#!/bin/sh
# Daily, from root's crontab: renews the Relay certificate when fewer than 30 days are left (certbot, DNS-01 through acme-dns, with its own config directory,
# apart from the audiobook stack's certbot and its cron) and hands the result to the audiobook nginx.
set -eu
docker run --rm \
  -v /opt/dudu-relay/certbot:/etc/letsencrypt \
  -v /opt/dudu-relay/hooks:/hooks:ro \
  certbot/certbot renew --cert-name dudu-relay.nature-lang.cn --non-interactive --quiet
/opt/dudu-relay/install-cert.sh
