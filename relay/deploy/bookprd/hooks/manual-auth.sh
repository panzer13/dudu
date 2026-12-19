#!/bin/sh
# certbot --manual-auth-hook for a signing that is done by hand once (a person or an agent adds the TXT record in the DNS panel): writes the name and the value it needs to
# /hooks/tokens.txt and waits until /hooks/go has as many lines as there are tokens (one `echo ok >> /hooks/go` per record added), at most 20 minutes.
echo "$CERTBOT_DOMAIN $CERTBOT_VALIDATION" >> /hooks/tokens.txt
want=$(wc -l < /hooks/tokens.txt)
n=0
while [ "$(wc -l < /hooks/go)" -lt "$want" ] && [ "$n" -lt 1200 ]; do sleep 1; n=$((n+1)); done
[ "$(wc -l < /hooks/go)" -ge "$want" ]
