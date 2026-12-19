# Relay 设计（2026-12-09）

Go 服务、Desktop 插件、iPhone 和 Android 均已实现 Relay。生产 Relay 于 2026-12-12 从 `bookprd` 迁至 `dudu`，沿用原域名、数据和限速配置。新机通过 acme-dns 自动续期。[当前部署](../relay/deploy/dudu/README.md) · [旧机部署记录](../relay/deploy/bookprd/README.md)

**生产默认使用文字模式，单台电脑可加入完整传输白名单。** 普通电脑及手机各限速 256 Kbit/s，支持按电脑 ID 封禁。生产仍接受旧客户端的签名登记，按插件版本控制首次登记将在兼容版本分发后启用。[首次切换步骤](../relay/README.md#publishing-and-admitting-desktop-releases)

## 已定的事（主人 2026-12-09）

- 域名：`dudu-relay.nature-lang.cn`。
- 名字就叫 **Relay**（不叫「中转」，也不叫「Dudu Relay」）；默认关闭，在嘟嘟设置 → 手机控制里手动开启。
- v1 的 relay 能看到明文（和现在自己搭的公网地址一样）。
- 与 Cloudflare 无关。
- 普通文字 Relay 不开放 DSH 的网页（`/ui/`），这不影响原生功能：聊天、事项、看板、收件箱、搜索、嘟嘟设置、发送文字都走原生接口（`/api/v1/`）。
- 手机上增加网页资源缓存（与 relay 无关，设计见 `docs/webview-performance-research.md`「决定：手机上增加网页资源缓存」）。
- Desktop 开启 Relay 时显示「确认开启」弹窗。连接状态放在开关旁边，重连按退避算法最多间隔 60 秒。标题旁只显示可复制的电脑 ID，完整 Relay 地址在电脑界面、二维码弹窗和手机上均隐藏。定稿文案见下文「界面」。
- 服务器：带宽 3 Mbit/s，月流量 300 GB（和现有的 frp 等共用）。
- 隐私政策：主人 2026-12-10 说不需要改（「app 没有做任何改动」），`docs/privacy.md` 不动。

## 要解决的问题

手机和电脑不在同一个网络、电脑又没有公网地址时，现在只能自己搭 frp 这类转发服务，再把地址填进插件。
relay 是一台公网服务器：电脑主动连出去，手机连到服务器，服务器把手机的请求转给电脑。不用登录，不用自己配地址。

## Orca relay 是怎么做的

读的是 `stablyai/orca` 的 `cloud/` 目录（MIT 许可）和客户端里 relay 相关代码。

- 电脑和手机都**主动连出**到 relay，relay 把两条连接接起来，只转发数据。
- 电脑的身份是它的公钥：`relayHostId` 是公钥 SHA-256 的前 16 个字符；连接时 relay 发一个只有这把私钥能解开的挑战，答对才算数。
- 手机配对用电脑向 relay 要的一次性邀请（10 分钟有效、最多试 5 次、间隔 2 秒），再换 30 天会轮换的凭据；手机和电脑之间在 relay 之上还有端到端加密。
- 防滥用：每台电脑最多 8 条连接，首帧 2 秒内必须到，未认证请求体 ≤ 4 KB，空闲 10 分钟断开，15 秒 ping、75 秒没回应就断，未认证连接按来源 IP 限速（IPv6 按 /64）。
- 云端是多区域（GCP、Cloudflare Durable Objects、Postgres、director），对我们是过度设计，不照搬。

**关于「不登录」**：手机端确实不要账号，但**电脑端**连 relay 必须带 Orca 账号签发的 JWT（`jwt.ts` 验证 ES256，`purpose: host-control`；客户端有 `SIGNED_OUT`、`relayEntitled`）。
Orca 把「不让别人乱用」押在电脑端登录上，不是押在 App 上；我在源码里没有找到匿名通道。

## 总体方案

```
手机 App ──HTTPS──▶ https://<hostId>.dudu-relay.nature-lang.cn（App 自己拼出来，用户看不到）
                                          │ nginx（TLS）
                                          ▼
                                 ┌──────────────────┐
                                 │ dudu-relay (Go)  │  路径白名单 / 凭据形状 / 限额 / 封禁
                                 └──────────────────┘
                                          ▲
电脑插件 ── 主动外连一条 HTTPS（Upgrade）──┘  升级后角色反转：relay 发请求，电脑回答，转进本机 3170
```

**长连接**是电脑主动连到服务器、并一直保持着的那条连接（行话叫「隧道」，本文不再用这个词）。电脑在路由器后面，外面的手机连不进去，但电脑能主动连出去；插件连上服务器后不挂断，服务器收到手机的请求，就顺着这条连接转给电脑，电脑的回答原路返回。你现在用的 frp 做的是同一件事。

- **地址对用户隐藏，所以对手机来说它是一种新的连接方式，不是一个公网地址。** 二维码里不放地址，只放一个编号 `relay=<hostId>`；App 用自己内置的域名拼出 `https://<hostId>.dudu-relay.nature-lang.cn`，连接详情里只写「Relay」。探测、`connect`、长轮询、开页面都照旧。
  代价：**已发布的 App（含 143）不认识 `relay=`，用不了 Relay，要等 App 更新**（如果仍用 `public=`，旧 App 的连接详情和报错里会把地址显示出来）。先插件、后 App：插件里默认关闭，所以不影响任何人。新 App 声明新能力（暂名 `relay`）；只是加字段，`tests/native-app-contract.test.ts` 和 `docs/compat-deprecations.md` 不用动。
- **长连接不是 WebSocket**（项目规定不加）：一次普通 HTTPS 请求带 `Upgrade: dudu-tunnel`，返回 101 后，同一条连接上跑 HTTP/2，方向反过来。手机原有的 `/api/v1/`、长轮询、视频 Range、上传、`/ui/` 页面都原样走，不用另造多路复用协议。
- **每台电脑一个独立的源**：`<hostId>` 是电脑公钥哈希的 16 位小写 base32。WebView 的页面和 Cookie 按源隔离，共用一个源，一台电脑的页面就能碰到别的电脑的 Cookie。电脑注册和 `/healthz` 在根域名 `dudu-relay.nature-lang.cn`。
- **电脑侧（Desktop 上开启）**：嘟嘟设置 → 手机控制里有「Relay」开关，默认关闭。开启时插件生成 Ed25519 密钥（`~/.dsh/dudu/relay-host.json`，权限 600），算出 `hostId`，连上长连接。界面不显示任何地址，也不能改（服务器域名写在插件和 App 里）。relay 对注册的电脑不设账号。界面见「界面」。
- **relay 不认识手机**：不发凭据，不存设备，不做配对。配对码、设备令牌、撤销全是插件现有的那一套。

## 协议（v1，实现以这一节为准）

**名字和常量**
- 根域名 `dudu-relay.nature-lang.cn`（relay 用环境变量 `RELAY_DOMAIN`，插件和 App 内置同一个常量）。电脑的来源是 `https://<hostId>.dudu-relay.nature-lang.cn`。
- `hostId`：电脑 Ed25519 公钥（32 字节原文）的 SHA-256，取标准 base32（RFC 4648，小写，无填充）的前 16 个字符，正则 `^[a-z2-7]{16}$`。
- 配对链接里多一个可选的查询项 `relay=<hostId>`（最多一个；格式不对的 App 忽略）。链接的基础地址仍是那台电脑的内网地址，旧 App 照常解析、忽略它不认识的项。
- App 在 `POST /api/v1/connect` 的 `capabilities` 里声明 `relay`。
- `ready`（connect 的响应）新增两个可选字段：`textOnly: true`——只有这个连接是经 relay 来的才有；`relay: { hostId }`——只有 App 声明了 `relay`、并且这台电脑开着 Relay 才有（已配对的新版 App 凭它补上 Relay 这条路线，不用重新扫码）。`computer.addresses` 里**不放** Relay（旧 App 的路线类型只认 `lan`、`public`，多一个类型会让它解码失败）。
- 路线的顺序：内网、公网，最后才是 Relay；界面不显示 Relay 的地址，也不记进日志、提示、无障碍文字。

**电脑接入 relay**（插件 → relay，`POST https://dudu-relay.nature-lang.cn/v1/tunnel`）

```
Connection: Upgrade
Upgrade: dudu-tunnel
Authorization: Dudu-Relay v=1,pub=<公钥 base64url>,ts=<Unix 秒>,id=<16 字节随机数 base64url>,sig=<签名 base64url>
```

- 签名：Ed25519，对 UTF-8 字符串 `dudu-relay-v1\nPOST\n/v1/tunnel\n<ts>\n<id>` 签名；base64url 都不带填充。
- Relay 检查 Upgrade 请求、电脑签名、时间偏差（最多 60 秒）、请求重放和封禁状态。首次见到这把公钥，返回 `401` 和 `X-Dudu-Relay-Challenge`。挑战绑定公钥，60 秒内有效，服务重启即失效。插件对 `enroll.<challenge>` 作为请求 ID 再签一次，同时附上 `X-Dudu-Relay-Batch` 与 `X-Dudu-Relay-Proof`。发布包内的原生组件用本批次密钥对协议标记、批次、电脑公钥和挑战计算 HMAC-SHA256。
- Relay 验证证明并检查来源和批次的新注册限额，将完整电脑公钥、批次和登记时间写入 SQLite。已登记的公钥只需签署新的连接请求。隧道获准后回 `101 Switching Protocols`，带 `Upgrade: dudu-tunnel`、`Connection: Upgrade`、`X-Dudu-Relay-Host: <hostId>`、`X-Dudu-Relay-Mode`（`text`、`images` 或 `full`）。所有电脑仍受在线数量限制。
- 失败：`400`（不是升级请求）、`401 RELAY_AUTH`（验签、时间、重放）、`429`（限额，带 `Retry-After`）、`503`。插件对任何失败都按「流程」里的退避重试，界面不区分。
- 101 之后，同一条连接上跑 HTTP/2（先验知识，没有 TLS 协商和 `h2c` 升级）：**relay 是 HTTP/2 客户端，电脑是 HTTP/2 服务端**。relay 每 15 秒发 PING，10 秒没有回应就判定掉线；同一个 `hostId` 的新连接顶掉旧连接。
- 电脑侧每个请求只转给插件自己开的、只听 `127.0.0.1` 的口子（临时端口），目标写死，不是通用转发。

**手机 → relay → 电脑**：见下一节；`Host` 是 `<hostId>.<根域名>`；电脑不在线返回 `503`，响应体 `{"ok":false,"error":{"code":"HOST_OFFLINE","message":"…"}}` 并带 `Retry-After`。

**插件那个只听本机的口子**：经 relay 来的请求走它，和 3170 共用原生 API 的处理代码。默认是文字模式：
- 路径只剩 `/api/v1/`；`/web/open`、`/ui/` 和不认识的路径一律拒绝；请求体上限 1 MB。
- `POST /api/v1/connect` 的响应带 `textOnly: true`；这个连接（`connection.viaRelay`）之后：RPC `session.attachment`、`session.file`（智能体交付的文件，整个读出来，最大 16 MB）、`assistant.reply.image`（待办里的图片）、`file.upload`、`web.open`、`web.resource`、`web.invoke`、`web.close`、`web.stream.open`、`web.stream.next`、`web.stream.close`，以及 HTTP 的 `/api/v1/file/upload`、`/api/v1/file/video`、`/api/v1/file/video/cover`、`/api/v1/file/video/stream/…`，都回 `FORBIDDEN`（已有的错误码和文字「电脑拒绝了此操作。」，不新增文字）。
- `navigation.get` 在所有连接上返回完整导航。手机保留设置齿轮、侧边栏和会话入口；普通 Relay 仅在点击要打开网页的入口时显示顶部胶囊「Relay 模式下无法打开此页面」（主人 2026-12-10 指定，原先是通用的「页面未能打开」），白名单 Relay 照常打开网页。
- 完整导航约 26 KB（大部分是图标）。声明了 `navigation.version` 的手机带上手里那份的版本号，列表没变时只收到 `{ unchanged: true }`（连外层约 110 字节），不再每次重传（`docs/phone-connection.md`）。

## relay 对每个请求做什么

1. 按 `Host` 找到 `hostId`。找不到或电脑不在线，只要请求形状合格就返回 `503 HOST_OFFLINE` + `Retry-After`，不区分「不存在」和「离线」。
2. **路径白名单**：`/api/v1/`、`/web/open`、`/ui/`，其余 404（实现时对照 `native-server.mjs`、`web-page-http.mjs`、`phone-pages.mjs` 逐条确认）。
3. **凭据形状**（只看形状，真假由电脑上的插件判断，这是对原有校验多加的一道门）：

   | 路径 | 要求 |
   | --- | --- |
   | `POST /api/v1/probe` | 不要凭据；请求体 ≤ 4 KB；响应必须是 JSON |
   | `/api/v1/file/video/stream/<票据>` | 仅 GET/HEAD；路径里是 43 位票据；响应类型必须是 `video/*` 或 `image/*` |
   | 其余 `/api/v1/*` 和 `/web/open` | `Authorization: Bearer <43 位令牌>` |
   | `/ui/…` | Cookie `dudu_ui=<43 位令牌>` |

   不合格一律 `401 RELAY_AUTH`，不转给电脑。
4. 限速、额度、文字模式和封禁（见「带宽与额度」「文字模式」）。
5. 转发：去掉逐跳头和 `X-Forwarded-*`；响应里的 `Set-Cookie` 去掉 `Domain` 属性（否则一台电脑能给同级的其他电脑种 Cookie）；加 `X-Content-Type-Options: nosniff`；请求取消要传到电脑（已验证）；请求体上限与现有 `MAX_REQUEST_BYTES`（128 MB）一致。

## 能防什么，防不了什么

- **HTTPS 校验服务器身份。** nginx 出示 Let’s Encrypt 证书，覆盖根域名和每台电脑的子域名。
- **两端各有凭据。** 电脑用 Ed25519 签名证明自己持有 `hostId` 对应的私钥。手机经探测验证电脑之后才发送 43 字符的配对令牌，由电脑插件验证。只知道域名和 `hostId`，能发送受限的探测请求，无法操作已配对电脑。
- **转发范围限定在已注册的电脑。** Relay 转发的目标来自签名注册的隧道，请求路径也受白名单限制。
- **首次登记需要发行批次的证明。** 只知道域名、协议和公开源码，或复制以前的一次登记请求，都无法登记新的电脑公钥。第三方如果复用了官方二进制，或取得尚开放批次的密钥，仍可能登记自己的电脑。电脑白名单只对已准入的隧道生效。
- **控制滥用。** 运营方可查看各批次最近一小时的新增数量，调低上限或立即关停该批次的新登记。已登记的电脑继续使用自己的私钥重连。确认某个身份滥用带宽后，可按 `hostId` 单独封禁。换一把本机私钥会产生新的身份，需要重新登记。

## 流程

**电脑接入**
1. 电脑向 `/v1/tunnel` 发起带 Ed25519 签名的 Upgrade 请求。第一次使用时，插件自动完成上节的批次挑战。每次重连都使用原来的电脑私钥。`hostId` 由公钥算出。
2. 连接升级成 HTTP/2。relay 每 15 秒 ping，10 秒没回应判定掉线；同一 `hostId` 的新连接顶掉旧连接。
   **连不上或掉线了，就一直重试，永不放弃**（主人 2026-12-09：「应该使用 backoff 算法一直重试，到最后 60s 重试一次」）：间隔 1、2、4、8、16、32 秒，之后每 60 秒一次；每次再乘一个 0.8–1 的随机数（只往短的方向，所以最长不超过 60 秒），免得 relay 重启后所有电脑同一秒重连。连上并保持了 30 秒以上，间隔回到 1 秒；用户刚打开开关、网络变化、电脑从睡眠里醒来时，立即试一次并回到 1 秒（后两个信号插件里有没有，实现时核对）。「网络变化」只看通向互联网的地址（`networkSignature`，`host/relay-client.mjs`）：本机链路地址（IPv6 fe80::/10、IPv4 169.254/16）、IPv6 唯一本地地址（fc00::/7，系统给插着的 iPhone 建的隧道就用这种）和虚拟机、容器、系统自己建的网络（macOS 的 `bridge*`、`vmnet*`，Docker 的 `docker*`、`veth*`、`br-*`，`awdl*` 等）都不算，所以连接 iPhone、起停容器不会再让隧道无谓地重开（2026-12-10；原先每次这类网络出现或消失都重开一次，一天里重开了 30 多次，不少只开了 9 到 19 秒）。不管什么原因（relay 不在线、返回 429 额度用完、503、验签被拒），都按这一套重试，界面不区分原因，一直是「正在连接…」。关掉开关就停。
3. 插件只转发原生 API 请求到自己开的 `127.0.0.1` 临时端口。这个入口验证设备令牌，并按隧道模式限制媒体。

**首次配对可以走公网 Relay。** 电脑启用 Relay 后手动生成新二维码，里面带 `relay=<hostId>` 和现有的电脑 ID、设备 ID、配对令牌。新版手机依次试内网、已填写的公网地址、Relay。即使前两个都不可达，只要 Relay 已连接、配对码有效，手机就能经 Relay 完成挑战核验和首次配对。电脑单独开启 Relay 也能走这条路，无需另填公网地址。

**已经配对的手机**从下次连接的 `ready` 或已连通时的 `routes.changed` 得到新地址、Relay 编号或关闭状态。电脑删除公网地址后，手机从可选线路中移除它，现有连接可继续用到下次重连。如果电脑关闭 Relay 时它是手机唯一能走的路线，手机要等内网或公网重新可用才能收到新配置。Relay 密钥变化后也是如此，仍可直连的已配对手机能自动换用新编号。

## 带宽与额度

relay 没有账号，「用户」按下面三种单位算，都不用登录：

| 单位 | 怎么认 | 管什么 |
| --- | --- | --- |
| 每台电脑 | `hostId` | 总速度、月流量；一台电脑通常就是一个用户 |
| 每台手机 | 原生请求里的设备令牌取哈希，只在内存里按哈希记数，不存令牌 | 原生接口的速度；手机不用改 |
| 每个来源 IP | 连接来源 | 防刷：新注册、失败次数 |
| 每个发行批次 | 插件版本对应的批次密钥 | 最近一小时新登记数量、登记上限和停用 |

`/ui/` 页面和视频票据的请求没有设备令牌，算在电脑头上。没有账号，所以所有人额度一样；某台电脑要加额度，用管理命令按 `hostId` 单独调。

两种限制：
- **限速**：令牌桶，Go 里给转发的读和写各套一层 `rate.Limiter`，请求、响应分开算；超了是变慢，不是报错。
- **总量**：按月累计（双向），用完返回 `429 QUOTA`。

默认值按服务器 3 Mbit/s、月流量 300 GB 与其他服务共用的条件设定，环境变量可调。普通连接走文字模式；运营方可给指定电脑开放图片传输。

| 项 | 默认 |
| --- | --- |
| 全服务总速度 | 2 Mbit/s（留 1 Mbit/s 给现有的 frp 等） |
| 全服务月流量 | 250 GB（留 50 GB），用完返回 429，下月恢复 |
| 每台电脑子域名速度 | 所有手机和请求合计持续 256 Kbit/s（32 KB/s），上行、下行分别计，突发 1 MiB |
| 每台手机速度 | 256 Kbit/s（上行、下行分别计） |
| 每台电脑月流量（双向） | 5 GB |
| 同一来源 IP 同时在线的电脑 | 5 |
| 同一来源 IP 新注册电脑 | 10 个 / 小时（IPv6 按 /64） |
| 同时在线的电脑总数 | 2000 |
| 每台电脑并发请求 | 64，其中大传输 4（和插件的 `transfers` 上限一致） |
| 电脑返回 401 的来源 IP | 10 分钟内 20 次 → 在 relay 封 1 小时 |
| 形状不合格的请求 | 401，按来源 IP 限速 |
| 请求空闲 | 2 分钟无数据断开（和插件 `IDLE_TIMEOUT_MS` 一致） |

另有本机管理命令，可封禁某个 `hostId` 或来源 IP。

### 流量从哪来，怎么省（2026-12-10）

主人的电脑第一个忙碌的下午用了 42 MB（Relay 日志按每个请求的字节数算）：**约 85 KB 的整份看板列表读了 247 次，20.9 MB，占一半**（334 次里 228 次离上一次不到 10 秒：会话每记下一条回答、一个已读标记，电脑就推「看板变了」，手机把整份看板重读一遍）；约 225 KB 的一项 28 次，6.3 MB；其余是 30 到 80 KB 的列表和很多很小的请求。回答是原样的 JSON 文字，没有压缩。三项措施：

1. **压缩**：走 Relay 的回答，只要手机的请求带 `Accept-Encoding: gzip`（URLSession 和 OkHttp 自己带、自己解）且回答不小于 1 KB，插件就发 gzip（`Content-Encoding: gzip`、`Vary`）。Relay 和 nginx 把请求头和压缩后的内容原样转发（`relay/internal/edge` 的 `TestCodedAnswerPassesThroughByteForByte`），Relay 按压缩后的字节计流量。普通地址（内网、自己的公网地址）不压缩。
2. **没变就不重传**：声明了 `board.version` 的手机把手里那份看板的版本号随 `board.list` 带来（`known`），电脑上的看板没变，只回 `{ unchanged: true, version }`（`docs/phone-connection.md`）。
3. **走 Relay 的手机，推送合并**：`board.changed` 对走 Relay 的手机最多每 5 秒一次（`RELAY_BOARD_GAP_MS`）：第一次变化立刻推，之后的变化合成一次，在间隔结束时推；普通地址的手机还是 0.4 秒。

4. **会话列表也「没变就不重传」**（`sessions.version`）：那一项约 225 KB 的回答查出来了，是 **`session.list`**（整份会话列表）。依据：请求体恒为 81 字节，正好是 `{"id":"<36 位>","method":"session.list","params":{}}`；回答大小恒定在 224,0xx 到 224,4xx 字节（一整天只差几百字节，是整份列表，不是越长越大的记录）；耗时 4 到 15 秒，正好是 225 KB 按每台电脑 32 KB/s 限速传完的时间；一连串间隔约 10 秒（传 4 到 5 秒、等 5 秒）。出处是 iPhone 侧栏打开时的轮询：`SidebarView` 每 5 秒重读一次整份会话列表（`refreshSessions`），侧栏开着时就是接近占满 256 Kbit/s 的 180 Kbit/s。现在声明了 `sessions.version` 的手机带版本号（`known`），电脑回 `{ unchanged: true }`（约 110 字节）或 `{ sessions, version }`；没声明的手机仍收到数组。
5. **日志里看得出是哪个调用**：插件在每个 `/request` 回答里加 `X-Dudu-Rpc: <方法名>`（只有 API 自己的方法名，没有内容）；Relay 记进日志行（`rpc=session.list`），并且不转给手机。**Relay 的这一改动已在源码里，但没有上线**：生产的 Relay 要和「首次登记」一起切换（见「上线情况和剩下的事」），直接换会把没登记的电脑挡在外面。所以插件自己也记：`diagnostics/answers.jsonl`，每条一行，只记 20 KB 以上的回答（方法、压缩前后的字节、是否走 Relay、耗时，没有内容），`host/answer-log.mjs`。

上线后用日志核对：约 85 KB 的看板回答应变成十来 KB，225 KB 的会话列表应变成 112 字节的「没变」，一次忙碌下午的总量应降到原来的十分之一左右（还没核对；插件更新后看 `answers.jsonl` 的 `raw` 和 `sent`）。

## DSH 网页有多重

手机上的 DSH 网页（`/ui/`）不是嘟嘟的页面，是 DSH 电脑版自己的整套网页前端：插件把已安装 DSH 的网页和全部插件的前端代码取出来，原样发给手机的 WebView，每次打开都在手机上完整启动一遍。嘟嘟自己的设置页是 App 原生画的，不走这里（`native/ios/AGENTS.md`；`host/phone-pages.mjs` 里那套 758 KB 的网页版已经没有 App 在打开）。

在隔离的 DSH（0.2.2-rc.5）里量过，页面文档加它引用的资源，以及 DSH 的模块清单（`window.__DSH_BOOT__`）里的插件包，都按压缩后服务器实际发出的字节数算：

| 页面 | 页面本身 | 插件包 | 合计 | 浏览器要解析的 JS |
| --- | --- | --- | --- | --- |
| 设置、插件、轨迹、上下文、编队、工具（六种完全一样） | 0.5 MB | 4.4 MB | **5.0 MB** | 14.6 MB |

另外还有按需加载的资源：字体 0.4 MB（用到才下）、代码高亮语言包 0.4 MB（有对应语言的代码块才下），没算进去。
插件包里最大的一块是**嘟嘟插件自己的 `client.js`**：电脑版面板的前端，5.6 MB（压缩后 2.9 MB，占 5.0 MB 的一半以上）。它会往 DSH 的会话标题栏、侧栏会话行、权限选择框和悬浮层里加东西（`conversation.session.header.*`、`sidebar.workspaces.session.row.action`、`conversation.input.permission`、`shell.overlay`），手机上的 DSH 网页多半用不到它，但**还没有验证**，会话类页面（轨迹、上下文等）可能会碰到。
所有资源都是 `Cache-Control: no-store`，iPhone 的 WebView 用不保存数据的存储并忽略本地缓存，Android 关了缓存，所以**每次打开都重新下载**（只有 5 分钟内回到同一个页面，由页面池保留，不用重下）；真机日志里打开一个页面要 18–25 秒（2026-11-13，见 `docs/webview-performance-research.md`）。

按 3 Mbit/s 传 5 MB 约需 13 秒，按每台电脑 256 Kbit/s 的持续速率约需 156 秒（忽略突发额度）。所以 DSH 网页在文字模式下不开放。
这个量法没用真实浏览器，只数了页面和模块清单里一定会下载的部分；你的电脑上装了更多插件时会更大。

与 relay 无关、对内网和自己的公网地址也有好处的两件事，由你决定要不要做：
1. 手机的 DSH 网页不加载嘟嘟插件自己的 `client.js`（约省一半以上）。用不用得到它由我来验证：在隔离 DSH 里，把六种页面各用「带」和「不带」它打开一次，对比能否正常启动、内容是否一样；这需要一个浏览器（这台机器没有 Chrome，只有 ego lite，要你许可，或者我下载一个测试用的 Chromium）。
2. 让版本固定的静态资源可以缓存，第二次打开基本不用再下载。**已决定做（2026-12-09）**，设计见 `docs/webview-performance-research.md`。**现在没有任何网页资源缓存**：调研文档（`docs/webview-performance-research.md`）里的「稳定资源地址 + 私有缓存 + 校验」只是方案，标明尚未实现；已有的缓存是电脑端把 DSH 前端文件读进内存（省电脑读盘，不省手机下载）、页面池，以及手机上对话、看板、图片的内容缓存。2026-11-13 做过的预加载在 11-15 已经去掉。

## 文字模式和电脑白名单

Relay 默认走文字模式，对话、事项、列表和设置照常。内网与自填公网地址支持完整功能。

挡的是：
- 电脑 → 手机：图片和视频的读取（RPC `session.attachment`，`/api/v1/file/video`、`/api/v1/file/video/cover`、`/api/v1/file/video/stream/…`）。
- 手机 → 电脑：通用文件上传（`file.upload`、`/api/v1/file/upload`），以及发消息、转发、新建事项时随请求携带的照片和文件附件。
- DSH 的网页：`/web/open` 和 `/ui/`（插件管理、DSH 设置、上下文洞察、自动化任务、会话的轨迹、编队、工具）。每次打开要下载约 5 MB，见下一节。这些功能在普通文字 Relay 下不可用，在内网或自己的公网地址下照常。
- 不挡：文字内容（`files.read`、diff 等本来就有 256 KB 上限），以及嘟嘟自己的设置页（App 原生画的，走 `settings.data`，不是网页）。

两道关：
1. **relay 硬挡**（成本由 relay 的运营者控制，改插件绕不过）：`/api/v1/file/` 下四条路径、`/web/open`、`/ui/` 直接 403；`/api/v1/request` 的请求体 ≤ 1 MB、响应 ≤ 4 MB（兜底，挡住夹在 RPC 里的大图），超了断开。
2. **插件温和降级**（让手机少出错）：长连接来的请求不进 3170，进插件另开的、只听本机的入口（`127.0.0.1` 上系统选的临时端口），用同一套处理代码但标明「来自中转」；上面这些方法直接返回统一的「文字模式」拒绝，不去读图片和视频文件。入口分开，所以不会误伤内网和自己搭的公网地址，局域网上的人也没法伪造。

**电脑白名单（2026-12-10）**。在 `RELAY_IMAGE_HOSTS` 中填入连接详情或 Desktop 显示的 16 位电脑 ID，也可沿用完整电脑子域名，多个条目用逗号分隔。重启 Relay 后配置生效。登记时服务端从已验证的公钥确认 ID，为白名单电脑返回 `full`。手机按正常连接收发图片、视频和文件，播放视频，打开已授权网页。白名单免除 Relay 的带宽、月配额和通用请求体大小限制。流量按 ID 计量，电脑登记、手机配对、网页会话验证和防刷照常。[运维说明](../relay/README.md#configuration)

iOS 和 Android 的「连接地址」展示电脑同步的内网、公网和 Relay 路线。Relay 行只显示可复制的 ID，复制后显示两秒勾号，当前路线标记「使用中」。普通文字 Relay 下，加号菜单的附件入口变灰，下方一行灰色小字「Relay 连接无法传输图片、视频等文件」，前面是琥珀色斜线圈（15 pt，白色斜线；限制不是出错，所以不用红色；主人 2026-12-10 在五个方案里选了第 5 个，原先是整行红字）。点需要下载的图片或视频，使用已有顶部胶囊提示「Relay 模式下无法传输图片」或「Relay 模式下无法传输视频」，左侧为红色错误图标。手机已缓存的内容可以打开。白名单连接使用普通附件菜单。旧服务端若返回 `images`，兼容其照片权限，菜单提示「Relay 连接无法传输视频和文件」。

已发布的旧 App（含 build 143）忽略配对链接里的 `relay=`。支持 Relay 的手机依次尝试内网、公网和 Relay。连接详情在使用中继时显示「已连接 · Relay」。

## 界面（2026-12-09，第四版，先做电脑）

前几版被主人否决或改掉，最后的指示是：卡片里只留他给的一句话，其他都不用说；没有「连接失败」这种说法；状态放在右边。预览和中英文在 `.local/designs/relay-desktop-2026-12-09/`（`README.md`、`boards/board.png`）；更早的目录已作废。

- 嘟嘟设置 → 手机控制，「连接地址」和「已配对设备」之间一张卡片（复用 `kit.jsx` 的 `Row`）：左侧是名字「Relay」与只描述功能的副文本（句末不加句号，2026-12-10 审定）：「免费中继服务器，让手机可以随时连接到这台电脑的 Dudu」；右侧与整张卡片上下居中放置状态和默认尺寸开关（`Switch` `size="default"`）。
- 状态只有两种：**正在连接…**（转圈）和**已连接**（绿点）；关闭时没有状态，只有开关。连不上时一直是「正在连接…」，同时在后台退避重试（见「流程」）。卡片的高度不随状态变。
- 打开开关时先弹确认窗（点「开启」才开启，「取消」/ Esc / 点窗口外不变），关闭开关不弹窗、立即关闭。地址在电脑的界面里不显示，也不能改；二维码弹窗里连上之后多一行「Relay 已启用」，不写地址；连接指南最后一句加上「或开启 Relay」。
- 开启后，Desktop 的 Relay 标题旁显示本机的 16 位 `hostId`，连接和重连期间也可复制。复制按钮沿用连接指南的样式，成功后显示勾号 2 秒。关闭后隐藏 ID 和按钮。
- 确认窗沿用「放弃创建」的按钮和布局，宽 472 px。标题「确认开启」，正文沿用已审定的默认服务说明「数据将经过 Dudu 的中继服务器，只支持文字，不支持图片和视频」，按钮「取消」「开启」。电脑白名单的例外由服务端配置，这个弹窗当前仍说明默认策略。嘟嘟通过 `phone/relay` 开启前也先说明中转并确认。
- 手动地址行尾的垃圾桶打开「确认删除」，正文带所选地址，按钮为「取消」「删除」。清空地址输入框时不能保存，删除通过确认窗提交。
- 去掉了「本月额度已用完」这个状态：额度用完时也只显示「正在连接…」，每 60 秒试一次。主人要加回来再加。
- 手机连接详情、媒体占位和附件菜单的最新设计见 `.local/designs/mobile-relay-feedback-2026-12-10/`。

新增的中文是主人给的原文，英文我写；定稿后进 `ui/strings.js`（标 NEW）和 `docs/issues-ui-wording.md`。

## 隐私与日志

- relay 终止 TLS（在 nginx 上），能看到明文，包括令牌；这点和任何反向代理一样。开启确认窗说明「数据将经过 Dudu 的中继服务器，只支持文字，不支持图片和视频」（见「界面」）。端到端加密的难点在 WebView（页面请求没法做应用层加密），以后只能单独给原生接口做。
- 每个请求结束时，Relay 日志记录电脑 ID 的短哈希、请求类别、状态码、两个方向各自的字节数和耗时。生产容器按文件大小轮转，每个文件最多 20 MB，最多 7 个。请求日志不含请求头、正文或令牌。
- SQLite 按完整 `hostId` 和 UTC 月份累计请求体与响应体的字节数，每 30 秒写入一次。运维命令 `stats` 显示本月流量前十。只读查询可以列出所有有流量的 ID，或按 Desktop 复制的 ID 单查。两次读数的差值可以估算采样期间的双向合计平均带宽。历史分钟速率没有单独保存。[线上查询命令](../relay/deploy/dudu/README.md)
- SQLite 保存批次校验密钥和限额、电脑公钥及其所属批次和登记时间、封禁名单、月流量和额度覆盖值。在线连接在内存里。数据库和备份应仅允许运营人员和服务账号访问，迁移时需要保留已登记公钥，以便已关闭批次的电脑继续重连。
- relay 是可选的，默认关闭。隐私政策和 App Store 隐私问卷：主人 2026-12-10 说不需要改，不动。

## `relay/` 目录与部署

```
relay/
  cmd/dudu-relay/        入口：serve、healthcheck、管理命令（封禁、额度、统计）
  internal/
    edge/                按 Host 路由、路径白名单、凭据形状、反向代理、限速与额度、封禁
    tunnel/              电脑注册与验签、重放缓存、长连接（反向 HTTP/2）、掉线检测
      tunneltest/        测试用的「假电脑」（二进制不链接它）
    store/               SQLite（批次、电脑登记、封禁、月流量、单台电脑额度）
    server/              环境变量、装配、管理端口
  Dockerfile             多阶段，纯 Go、不开 CGO，最终镜像 distroless nonroot
  docker-compose.yml
  README.md              运维：环境变量、nginx 配置、DNS、证书、备份、管理命令
```

- 库：标准库 `net/http`、`crypto/ed25519`；`golang.org/x/net/http2`；`golang.org/x/time/rate`；纯 Go 的 SQLite（`modernc.org/sqlite`）。不需要自己写 TLS 和证书。
- **你的服务器 443 端口上已经是 nginx**（orca 站点），所以 relay 容器只听本机 HTTP，由 nginx 终止 TLS。nginx 里新增一个 `server`，`server_name` 为 `dudu-relay.nature-lang.cn` 和 `*.dudu-relay.nature-lang.cn`，要点：`proxy_http_version 1.1`、透传 `Upgrade`/`Connection`、`proxy_buffering off`、`proxy_request_buffering off`、`client_max_body_size` ≥ 130m、读写超时足够长、带上 `X-Forwarded-For`。relay 只信任来自 nginx 的 `X-Forwarded-For`（只监听本机或 Docker 内网）。
- DNS 在 Vercel（`ns1.vercel-dns.com`）。`nature-lang.cn` 现在有一条通配记录指向 Vercel，所以 `dudu-relay.nature-lang.cn` 和它的任何子域名**现在都解析到 Vercel**。需要加两条 A 记录（`dudu-relay` 和 `*.dudu-relay`）指向你的服务器，更具体的记录会盖过通配。
- 证书：要一张同时覆盖 `dudu-relay.nature-lang.cn` 和 `*.dudu-relay.nature-lang.cn` 的证书，通配符必须用 DNS 验证申请，Vercel DNS 有 API；用哪个工具（certbot、lego、acme.sh）部署时选一个并验证，到期自动续。
- 运维数据在 `/data`，本地管理端口提供注册和流量指标。恢复数据库时须一同恢复批次、电脑登记、封禁及流量额度。
- 自托管：界面里不提供（地址对用户隐藏）；只能改插件的配置文件，并且只有自己编译、内置了自己域名的 App 认。relay 本身不依赖我们的账号体系，`full` 模式给这种情况用。

## 测试（按项目的精简规则）

- **插件**（`npm test` 里的三个文件，毫秒级，没有真实等待）：`tests/relay-backoff.test.ts`（退避：1、2、4…32 秒，之后 60 秒封顶，抖动只往短的方向，稳定 30 秒后重置）；`tests/relay-client.test.ts`（电脑和 relay 之间的约定：签名的 Upgrade 请求、HTTP/2 反向、只把原生接口转给自己的口子、取消传到电脑、断了按退避重试、被拒绝时仍是「正在连接」；relay 是用 Node 写的假的）；`tests/native-relay-mode.test.ts`（文字模式：口子只服务 `/api/v1/`，媒体和网页方法回 `FORBIDDEN`，`ready` 里的 `textOnly` 和 `relay` 只给声明了 `relay` 的 App，请求体 ≤ 1 MB，关掉 Relay 就关掉经它来的连接，`navigation.get` 保留网页入口，配对链接里的 `relay=`，开关的保存、重启后恢复和界面不显示地址）。
- **relay**（`cd relay && go test -race ./...`，也是 `npm run relay:test`；约 95 个用例，没有睡眠和轮询）：电脑验签、防重放、时钟偏差、注册限额；路径白名单和凭据形状（每一类路径一条，含点段和编码）；`Set-Cookie` 的 `Domain` 剥离和跨电脑隔离；限额、封禁、文字模式；一个端到端（relay 在进程内起，Go 的 HTTP/2 服务端冒充电脑：注册 → 请求 → 长轮询 → 取消 → 掉线）；Go 和 Node 对同一个种子算出同一个 `hostId` 和签名（已知答案，两边都有）。
- **App**：Android `RelayTest`（7 个）、iPhone `DuduTests/RelayRouteTests`（10 个）：链接解析、路线顺序、编辑地址后路线仍在、不显示地址、`ready` 的新字段。画面不写测试。
- **联调**（手动，脚本在 `.local/verify/`，不进 git）：`relay-integration.mjs` 用真的插件连真的 Go relay，从探测、配对令牌、`connect` 一直到文字模式的拒绝；`relay-integration-lifecycle.mjs` 空闲 75 秒不重连，杀掉 relay 后 100 毫秒内发现，relay 回来后 2.5 秒内重新连上。
- 不在真机上跑；真机检查放进发布前的手动检查（`docs/manual-release-e2e.md`）。

## 已验证与未验证

已验证（2026-12-09，这台机器）：
- 读了 Orca 的 relay 源码（「Orca relay 是怎么做的」里每条都来自源码，数字取自 `protocol-limits.ts`）。
- DNS 和服务器：`nature-lang.cn` 的 NS 是 Vercel；服务器 80、443、8443 有应答，443 是 nginx 1.27.5，证书只有 `orca.nature-lang.cn` 一个名字。
- 读了插件代码：页面 Cookie 名是 `dudu_ui`（43 位令牌）；原生接口用 `Authorization: Bearer`（43 位）；视频票据在路径里（43 位，空闲 10 分钟）；`/api/v1/probe` 无需凭据。手机解析二维码按字段名取值，多出的字段会被忽略。
- **本机联调**：真的插件连真的 Go relay（Node 24.14，macOS/arm64）。探测、`connect`（`textOnly`、`relay.hostId`）、媒体和 DSH 网页的拒绝、两边对同一把密钥算出同一个 `hostId`、长轮询、请求取消、空闲 75 秒不掉线、relay 被杀后自己连回来。
- `gofmt`、`go vet`、`go test -race`（约 95 个）、`CGO_ENABLED=0 go build` 通过。Android 106 个单元测试通过；iPhone 的 10 个新测试在 macOS 的临时 SwiftPM 工程里跑过（编进了 Xcode 的测试 bundle，但没有在模拟器里跑）；`npm run native:build` 通过。
- 嘟嘟设置里的 Relay 卡片：真实组件的渲染和你看过的设计图一致（4 张逐像素相同，第 5 张只差转圈的角度）。

已验证（2026-12-10，真实部署：真的 nginx、TLS、通配证书和通配 DNS）：
- 插件（`https.request` + `Upgrade: dudu-tunnel`）穿过 nginx 注册成功，`http2.performServerHandshake` 在 TLS 连接上工作；`relay-integration-live.mjs` 里的全部检查（探测、令牌形状、`connect`、文字模式的拒绝、DSH 网页的拒绝、别的电脑的名字、电脑走后 503）通过；`relay-integration-live2.mjs`：长轮询在 nginx 和 relay 后面等满 10 秒、900 KB 的请求通过（被限速到 12 秒，和 512 Kbit/s 吻合）、1.2 MB 的被拒（413 `TOO_LARGE`）、空闲 75 秒不掉线。
- 同一个 nginx 上的 bookapi、orca、book 在改配置并重载后照常答复；nginx 容器没有重启，生产的请求日志没有中断。
- 从大陆的网络访问通（没有被拦截）。

2026-12-10 的登记与限速验收：

- 在 macOS arm64 上安装用临时密钥构建的 Desktop 插件包，通过本地 TLS 代理连接独立的 Go Relay。两台模拟电脑登记后关闭该版本的新注册，第三台首次登记被拒。重启服务后，前两台都用原来的电脑密钥重连成功。单独封禁其中一台后，它的在线隧道被断开，重连返回 403；同一 IP、同一版本的另一台仍可转发请求。
- 定向测试还验证了旧批次保持关闭时，同一台未登记的电脑可凭新批次完成首次登记。两个批次可以同时开放。首次上线新机制时，旧服务的历史连接不算登记；仍使用不支持登记的旧插件且尚未登记的电脑会在切换后连不上。
- 两个模拟手机同时访问同一台电脑，扣除初始突发后，合计实测 255.6 Kbit/s。生产容器已核对每台电脑及每台手机均配置为 256 Kbit/s，公网 HTTPS 健康检查通过。按版本登记和按登记身份封禁的联调在隔离环境完成，新登记机制尚未切到生产。
- 跨 UTC 月初的请求曾在新月少记流量。隔离 SQLite 用例中，12 月的 1,000 字节和 1 月的 300 字节现在分别记入对应月份，旧月写入失败后重试也只记一次。修复随新版服务部署。

没验证：
- 电脑静默掉线（路由器丢了连接、没有 RST）的检测耗时：只用冻结进程试过（2 秒的 ping 和超时），没试默认的 15 秒 / 10 秒，也没试真实的路由器。
- **手机上的画面**：两个 App 的 Relay 行、灰块、变灰的「+」、圆点的位置，都没有在模拟器或真机上看过。
- iPhone、Android 的候选版本还需在真机上通过蜂窝网络验证首次扫码配对、文字收发和白名单电脑的图片收发。
- 限速的实际手感；页面重量是在隔离 DSH 里用脚本量的，不是真实浏览器。
- 仓库里的 `relay/Dockerfile`（多阶段、gcr.io）没在任何地方构建过：这台服务器拉不到 gcr.io 和 Docker Hub（只有腾讯的镜像），线上用的是 `relay/deploy/bookprd/Dockerfile.prebuilt`（`FROM scratch`，二进制在别处构建）。
- Go 的新版本：`x/net` 的 `NewClientConn` 已标记弃用，Go 1.27 里它变成对 `net/http` 的包装、`Ping` 的做法也变；线上二进制是 Go 1.26.1 构建的，换版本时端到端测试会说明有没有变。

## 上线情况和剩下的事

已做（2026-12-10）：
1. Vercel DNS 里加了 `A dudu-relay` 和 `A *.dudu-relay`，都指向 1.12.232.173（TTL 60）；中间临时加的两条验证用 TXT 记录已删掉。
2. 一张覆盖 `dudu-relay.nature-lang.cn` 和 `*.dudu-relay.nature-lang.cn` 的 Let's Encrypt 证书（DNS 验证，certbot 的手动模式，没有留邮箱，和服务器上已有的账号一样），到 2027-03-09。
3. 在 bookprd 现有的 audiobook nginx 容器里加了一个 `server`（先备份、先在临时容器里测试、原地改、`nginx -t` 通过后才重载；bookapi、orca 等照常）；Relay 本身是容器 `dudu-relay`（`/opt/dudu-relay`，`restart: unless-stopped`，不占宿主机端口，加入 `audiobook-net`）。

剩下的工作

1. 把 Relay 改动纳入 0.5.0 的发布提交，准备发行说明并交机主审核，配置正式发行密钥。2026-12-10 核对时，npm 的 `latest` 是 0.4.0，仓库尚未配置 Actions secret `DUDU_RELAY_RELEASE_SEED`。
2. 先分发支持首次登记的 Desktop 插件。备份生产数据库，保留原镜像，构建新版镜像，用正式插件对应的密钥开放 0.5.0 批次，再切换容器。之前只连过旧服务的电脑需要用支持登记的插件完成一次首次登记。图片权限按需要配置到指定电脑的完整子域名。
3. 在支持对应模式的服务上完成两端候选 App 的真机验收，再发布手机版本。[Relay 验收步骤](manual-release-e2e.md#relay-真机验收本版涉及-relay-时)

## 证书自动续费（已配好，2026-12-10）

**bookapi 是怎么自动续期的**：certbot 的 webroot 方式（HTTP-01），只能签具体的域名；Relay 要通配证书（每台电脑一个子域名，以后开网页时需要，见下），Let's Encrypt 规定通配只能用 DNS 验证，所以搬不过来（也不能放进 bookapi 那套 certbot：它的 `renew --webroot` 会把所有证书都按 webroot 续，通配的会失败，后面的 nginx 重载也不执行）。服务器又连不上 Vercel 的 API，所以用 **acme-dns**（公共服务 `auth.acme-dns.io`，主人 2026-12-10 同意）：

- 在 Vercel 加了一条一次性的 `CNAME _acme-challenge.dudu-relay → <账号>.auth.acme-dns.io`；服务器上注册了一个只能改这个名字、只能从这台服务器改的 acme-dns 账号。
- certbot 的手动模式用钩子 `hooks/acme-dns-auth.py` 把验证文字写进 acme-dns；已经用它真实地重签了一次（没有任何人工步骤），新证书已经装进 nginx。
- root 的 crontab 每天 04:17 跑 `/opt/dudu-relay/renew.sh`：证书剩不到 30 天就续，续完有变化就复制、`nginx -t`、重载（nginx 不接受新文件就把旧的放回去）。bookapi 自己的 03:00 的 cron 不受影响。
- 风险：续期要靠这个公共服务在线（挂了会每天重试，有 30 天）；它理论上能替 `dudu-relay` 下的名字回答验证、签出证书，碰不到 nature-lang.cn 的其他域名。
- 以后开网页、换更好的服务器时（如果新服务器连得上 Vercel），续期可以改成用令牌的 DNS 验证。

细节、检查和回滚命令在 `relay/deploy/bookprd/README.md`。

## 客户端兼容

- 已发布且尚不支持 Relay 的手机 App（含 iOS build 143）继续使用原有内网和公网路线。要从手机通过 Relay 连接，需要支持 Relay 的 App 版本。
- 电脑的密钥丢了就是一台新电脑（新 `hostId`）：已配对的新版 App 在下次连上时，凭 `ready.relay.hostId` 自己换上新的路线，不用重新扫码；但这要它先连得上（内网或公网）。

## 实现顺序（已做完，2026-12-09）

1. relay 本体：`relay/`，Go，本机联调通过。
2. 插件：`host/relay-client.mjs`、`host/relay-backoff.mjs`、`host/native-server.mjs` 的口子、`host/dudu-control.mjs` 的开关、嘟嘟设置里的 Relay 卡片和二维码里的一行、嘟嘟的 `phone/relay`。
3. App：`relay=` 这条路线、列表和详情写「Relay」不写地址、`textOnly`（图片和视频的灰块、「+」变灰、DSH 入口不出现）、视频图标换成 C、状态圆点居中（iPhone）。
4. 部署和证书自动续费已做（2026-12-10）；还没做：真机验证（见「上线情况和剩下的事」）。
