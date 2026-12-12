# Dudu Relay 生产部署

2026-12-12 从 `bookprd` 迁至腾讯云广州轻量服务器 `dudu`（`175.178.246.28`）。Vercel 的 `dudu-relay` 和 `*.dudu-relay` A 记录使用该地址，TTL 60 秒。服务器公网入口使用 TCP 443。

Docker Compose 位于 `/opt/dudu-relay/compose.yaml`。`dudu-relay-nginx` 终止 TLS，`dudu-relay` 通过 Docker 内网接收请求。当前镜像是 `dudu-relay:allowlist-20261212`。SQLite 存于 `/opt/dudu-relay/data/relay.db`，已迁移流量计数、配额和封禁表。

`/opt/dudu-relay/relay.env` 的 `RELAY_IMAGE_HOSTS` 配置完整传输白名单。普通电脑与手机各限速 256 Kbit/s，白名单电脑可传输媒体和文件并免除 Relay 的限速及月配额。`RELAY_ENROLLMENT=legacy` 保留旧客户端的签名登记及来源限制，按发布批次登记仍是程序默认值。白名单升级前的 Compose、环境及 SQLite 快照在 `migration-20261212/allowlist-cutover.*/`。

```sh
ssh dudu 'sudo docker exec dudu-relay /dudu-relay healthcheck'
ssh dudu 'sudo docker exec dudu-relay /dudu-relay stats'
ssh dudu 'sudo python3 -' < relay/deploy/bookprd/host-traffic.py
```

证书覆盖 `dudu-relay.nature-lang.cn` 和 `*.dudu-relay.nature-lang.cn`，本次签发的证书有效至 2027-03-12。DNS 验证由限制到新服务器公网 IP 的 acme-dns 账号完成。Vercel 的 `_acme-challenge.dudu-relay` CNAME 指向新账号。`dudu-relay-renew.timer` 每天 04:27 执行 `/opt/dudu-relay/renew.sh`，有新证书时检查并重载 nginx。模拟续期和 systemd 服务实测均通过。

```sh
ssh dudu 'sudo systemctl list-timers dudu-relay-renew.timer'
ssh dudu 'sudo journalctl -u dudu-relay-renew.service -n 30 --no-pager'
ssh dudu 'sudo /opt/dudu-relay/certbot.sh renew --cert-name dudu-relay.nature-lang.cn --non-interactive --no-random-sleep-on-renew --dry-run'
```

`bookprd` 上的 Relay 容器已停止。旧 nginx 入口暂时把仍使用缓存 DNS 的客户端转发到新机，转发使用 HTTPS 并验证证书。旧机配置和停机时的数据保留在原路径，转发前的 nginx 配置及 cron 备份在 `/opt/dudu-relay/migration-20261212/`。如需回切，应先同步新机最新 SQLite 数据，再协调恢复旧入口、A 记录及证书续期。
