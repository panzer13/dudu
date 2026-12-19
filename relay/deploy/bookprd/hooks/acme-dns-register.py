#!/usr/bin/env python3
"""One-time: makes an acme-dns account (https://github.com/joohoi/acme-dns, the public instance) for the Relay certificate and keeps its credentials in
/opt/dudu-relay/hooks/acme-dns.json (mode 600). Prints only the name the CNAME must point to: `_acme-challenge.dudu-relay.nature-lang.cn  CNAME  <fulldomain>`.
The account can only set the TXT record of that one name, and only from this server's address (allowfrom)."""
import json, os, sys, urllib.request

BASE = "https://auth.acme-dns.io"
PATH = "/opt/dudu-relay/hooks/acme-dns.json"
allow = sys.argv[1:]  # source networks that may update it, e.g. 1.12.232.173/32; none: from anywhere
body = json.dumps({"allowfrom": allow} if allow else {}).encode()
request = urllib.request.Request(BASE + "/register", data=body, method="POST", headers={"Content-Type": "application/json"})
with urllib.request.urlopen(request, timeout=30) as response:
    account = json.load(response)
account["base"] = BASE
with open(PATH, "w") as file:
    json.dump(account, file)
os.chmod(PATH, 0o600)
print(account["fulldomain"])
