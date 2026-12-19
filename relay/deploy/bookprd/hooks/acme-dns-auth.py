#!/usr/bin/env python3
"""certbot --manual-auth-hook (it runs inside the certbot container, /hooks is mounted there): puts the DNS-01 token into the acme-dns account that
`_acme-challenge.dudu-relay.nature-lang.cn` is a CNAME to. The apex and the wildcard of one certificate share that name; acme-dns keeps the last two values."""
import json, os, time, urllib.request

account = json.load(open("/hooks/acme-dns.json"))
request = urllib.request.Request(
    account["base"] + "/update",
    data=json.dumps({"subdomain": account["subdomain"], "txt": os.environ["CERTBOT_VALIDATION"]}).encode(),
    method="POST",
    headers={"X-Api-User": account["username"], "X-Api-Key": account["password"], "Content-Type": "application/json"},
)
with urllib.request.urlopen(request, timeout=30) as response:
    response.read()
time.sleep(6)  # the answer is served by acme-dns itself, so this only lets Let's Encrypt's resolvers see the change
