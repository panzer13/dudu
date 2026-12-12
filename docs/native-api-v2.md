# 嘟嘟手机 API v2 审核稿

建议把手机和电脑之间的协议分成三块。`board/snapshot` 只在建立或恢复列表时读取会话目录。`sync` 传消息和实际发生的变更。`config` 提供原生控件需要的配置值，按电脑缓存。iOS 和 Android 自己定义「进行中」「未读」「全部」及筛选规则。

本文覆盖从路由探测、配对后的连接，到聊天、事项、收件箱、任务、设置、文件和网页的手机接口。第 5 节逐项对应现有 99 个 v1 RPC。Desktop 内部接口和 Relay 注册协议的边界见第 6 节。

## 1. 连接和版本窗口

**新版 iOS 和 Android 支持当前 API 主版本及往前最多五版，一共最多六个主版本。** 每次发版用 `minApi = max(1, currentApi - 5)` 计算下限。v2 发布时可用 v1、v2。以后发布 v22 时可用 v17 至 v22，v16 起超出窗口。握手使用 App 实际实现的版本清单。App 和 `dsh-dudu` 的发布版本号用于诊断。只有需要改变已有接口契约时才增加 API 主版本。

| 手机最高版本 | 插件支持的协议 | 这条路线可用协议 | 手机行为 |
|---|---|---|---|
| v2 | v1 | v1 | 用 v1 |
| v2 | v1、v2 | v1、v2 | 用 v2 |
| v2 | v1、v2 | v1（旧 Relay） | 用 v1 |
| v22 | v17 | v17 | 用 v17，刚好差五版 |
| v22 | v16 | v16 | 提示升级电脑上的 `dsh-dudu` |
| v22 | v1、v17–v22 | v1（旧 Relay） | 尝试另一条已验证路线，提示当前 Relay 路线不支持可用的协议 |
| v22 | 只有 v23 | v23 | 提示升级手机 App |
| v11 | v1、v95–v100 | v1、v95–v100 | 提示升级手机 App。手机的窗口是 v6–v11。 |

1. 用现有 `POST /api/v1/probe` 验证电脑身份，再带已有配对凭据调用 `POST /api/v1/connect`。新版 App 保留 `app` 和 `capabilities` 声明，并附 `api`，例如 `{"api":[2,1]}`。认证后的旧版 `ready` 合法且缺少 `api` 字段时，认定插件支持 v1。超时、认证失败、404 和无效响应各自按连接错误处理。
2. 新插件给声明了 `api` 的 App 返回 `{"api":{"versions":[1,2],"route":[1,2],"plugin":"0.5.0"}}`。`versions` 列出插件已启用的业务协议，`route` 列出当前路线能转发的其中哪些协议。直连时两者相等。Relay 从已建立的隧道提供支持范围，缺省只提供 v1 路线。选出的版本要通过对应接口的连接确认。
3. 在手机窗口、插件和当前路线都支持的版本里取最高版本。选中 v1 时，使用本次 `ready` 建立的 v1 连接。新插件可以在协商结果为 v2 或更高时只返回发现信息，手机再调用 `POST /api/v{选中版本}/connect` 启用对应业务协议。按电脑和路线协商，重连或切换路线时重新选定。一个连接使用一套业务协议和游标。
4. 已验证的插件最高版本严格低于 `minApi` 时，手机进入 `PLUGIN_UPGRADE_REQUIRED` 状态，保留配对和离线缓存。建议中文文案「请在电脑上升级 dsh-dudu 插件后重试。」手机和插件有共同版本但当前路线无法转发时，尝试其他已验证路线，全部受限时提示 `ROUTE_API_UNAVAILABLE`。手机和插件没有共同版本，且插件提供比手机上限更高的协议时，提示 `APP_UPGRADE_REQUIRED`。这个条件也适用于插件同时保留了手机窗口之外的旧协议。剩余无交集的情况返回 `API_INCOMPATIBLE`。

五版窗口由新版 App 执行。已发布的旧 App 继续使用原 v1 契约，`/api/v1/probe` 和 `/api/v1/connect` 长期承担发现功能。随着主版本增加，手机在自身窗口内保留相应的协议适配器，通过同一组原生页面读写数据。切换协议时沿用配对、草稿和待发送命令，在选中的协议下重建同步位置。电脑的协议适配器复用同一份业务数据和操作权限。[现有握手](/Users/liulianfuren/Code/dudu/host/native-server.mjs:557) · [Relay 路由](/Users/liulianfuren/Code/dudu/relay/internal/edge/paths.go:35)

### 主版本、功能可用性和退役

主版本描述整套接口契约。任务列表即使从 v11 起就没改过，协商到 v100 时也通过 `GET /api/v100/tasks` 访问。插件可以用同一个处理器提供两版。新增可选字段或可选操作可留在同一主版本，旧客户端继续使用它认识的字段和操作。

协议保证该版本的基础操作。可选功能用连接返回的 `capabilities` 声明，App 在用户使用该功能时检查。比如 v100 手机连到了 v98 插件，双方仍能正常同步。某项功能确实需要 v100 插件时，只在该功能入口提示升级 `dsh-dudu`。同样的功能受 Relay 权限或 DSH 能力限制时，提示对应原因。

旧契约可以冻结并继续服务已有客户端。若 v11 正式退役，插件在握手的 `versions` 里停止公布 v11，共用的任务业务仍可由 v100 提供。桌面端退役沿用现有规则，在 `docs/compat-deprecations.md` 记录待退役路径和依赖构建，确认没有已配对设备依赖并经主人同意后停用。新版手机的五版窗口只决定它本次可选择的版本。

## 2. HTTP 约定

| 请求 | 形状及用途 |
|---|---|
| `POST /api/v1/probe` | 延用 `nonce` 和 `deviceId` 的挑战与身份校验。请求体上限 4 KiB，先验证身份再发送配对凭据。 |
| `POST /api/v1/connect` | 现有 `ready` 响应。新版显式声明 `api` 后可获得第 1 节的版本信息。 |
| `POST /api/v2/connect` | `{"app":{"platform":"ios","version":"0.5.0","build":"263451640"}}` → `{"connection":"c1","computer":{"id":"pc1","name":"Mac","addresses":[{"kind":"lan","url":"http://192.0.2.10:3170"}]},"device":"d1","media":"full","relay":"abcdefghijklmnop"}`。公开自有地址由电脑作为 `kind:"public"` 同步。开启 Relay 时返回 `relay`。`media` 为 `text`、`images` 或 `full`，以当前路线的权限为准。可选功能以字符串数组 `capabilities` 返回，缺省为空。 |
| `POST /api/v2/disconnect` | `{}` → `204`。结束该客户端的连接和临时会话监听。 |
| `POST /api/v2/sync` | 用已保存的游标同步实时数据，详见第 3 节。 |

第 3–5 节的相对路径以 `/api/v2` 开头。原生请求用现有配对凭据的 `Authorization: Bearer …`。连接后的请求另带 `Dudu-Connection`，服务端校验连接归属、版本和动作权限。主 App 和通知扩展各用自己的连接，共用本地已提交的同步数据。`GET` 和 `HEAD` 用于读取，`POST` 用于复杂查询、上传和业务动作，`PUT` 写入完整资源，`PATCH` 更新字段，`DELETE` 删除。`/ui/` 页面会话和媒体票据的鉴权见第 5 节。

- JSON 成功响应直接返回数据。无内容用 `204`，条件读取命中用 `304`。错误用 HTTP 状态和 `{"code":"CONFLICT"}`，仅在客户端确实需要时带 `field` 或 `details`。错误文案由 App 按错误码本地化。
- `PATCH` 只提交改变的字段。缺省字段保持原值，`null` 清空允许为空的字段。读模型只输出有值的可选字段。列表返回 `{items, next?}`，末页省略 `next`。游标是原样传回的字符串，时间统一为 Unix 毫秒。
- 发消息、创建、转发、立即运行等可重复执行的写操作使用 `Idempotency-Key`。相同配对身份和同一业务动作重试时复用同一个键。用业务记录或持久执行凭据判断结果，结果无法确定时回 `RESULT_UNKNOWN`，由 App 查状态。切换协议时继续使用原有的消息请求 ID，避免把一次待发送动作再执行一遍。任务编辑继续带 `rev` 检查并发修改。删除事项继续使用短期确认凭据。
- 字段名保持可读。省流量依靠扁平行、一次一个 ID、字段级增量、条件读取、正文分页。满足 gzip 协商且编码后更小的 v2 JSON 读响应可以压缩，直连和 Relay 都适用。媒体走流式 HTTP 请求和响应。

## 3. 看板和消息

### 3.1 建立列表

`GET /board/snapshot` 用于首次连接、手动校验或游标过期需要重建时。首次请求可带 `limit`，续页带 `after`。默认 50 行，分页共享同一个快照和事件游标。首屏可先画出来，完整快照提交后再从这个游标接上事件。平时重开 App 先显示缓存，再从上次游标补事件。

```json
{
  "cursor": "g7:300",
  "rows": [
    {
      "id": 42,
      "session": "baf962ec-cb38-40fb-9d6c-410981000042",
      "title": "优化手机同步",
      "status": "in_progress",
      "agent": "claude",
      "project": "p1",
      "labels": [3],
      "read": 100,
      "last": {"id":"m100","seq":100,"at":1796976000000,"preview":"开始检查同步日志"}
    }
  ]
}
```

| 行字段 | 含义 |
|---|---|
| `id`、`session`、`title` | 事项 ID、关联 DSH 会话 ID、唯一展示标题。嘟嘟行的 `id` 是 `"assistant"`，未接通会话的事项省略 `session`。 |
| `status`、`statusType` | `status` 是状态 ID。基础状态由 App 直接识别，自定义状态另带基础类别 `statusType`。iOS 和 Android 在本地把 `todo`、`in_progress`、`in_review` 归入「进行中」，嘟嘟自己的会话按现有规则保留在该分段。 |
| `agent`、`run`、`sleep` | Agent ID、执行状态和是否深度休眠。`run` 缺省为空闲，`sleep` 缺省为 `false`。 |
| `ref`、`priority`、`project`、`labels`、`source`、`due`、`created`、`updated`、`parent`、`children` | 可选的编号、优先级、项目和标签 ID、来源类别、截止/创建/事项修改时间、父事项 ID、子事项完成数与总数。用于现有属性显示和本地筛选。`children` 形如 `{"done":1,"total":2}`。详情另外读取描述、父子事项详情和来源。 |
| `pin` | 置顶排序键，未置顶省略。App 维护独立置顶区。 |
| `read`、`manualUnread`、`attention` | 已读位置、手动标未读、需处理的位置。`read` 缺省为 `-1`。`attention` 形如 `{kind,seq,id?}`，`kind` 为 `reply`、`question`、`approval`、`error`、`stopped`，`id` 在有对应消息时提供。 |
| `last` | 最近可显示的消息位置和时间。初始快照可带最多 240 字节 UTF-8 的单行 `preview`，供尚无正文的历史会话使用。普通新消息直接更新本地最近消息。 |

`rows` 只带每行的事实。手机按本地已读状态算红点、未读会话数和筛选结果，按消息时间和稳定 ID 排序。首次看到未读回复的消息位置时，通过 `messages:fetch` 分批取可展示部分。手机把消息写入本地后再亮对应红点。已经显示的缓存行在补同步期间继续可用。

### 3.2 传变化

`POST /sync` 请求为 `{"cursor":"g7:300"}`，可选 `waitMs`、`watch`、`watchRev`、`liveRev`、`have`。前台用 HTTP 长轮询，最多等 25 秒。后台唤醒可用 `waitMs:0` 补变化。无变化用 `204`，下次继续带同一游标。下例中的 `attention:true` 标记一条需要在首页计为未读的新回复。

```json
{"cursor":"g7:301","events":[{"type":"message.add","session":"baf962ec-cb38-40fb-9d6c-410981000042","attention":true,"message":{"id":"m101","seq":101,"rev":1,"role":"assistant","at":1796976000002,"text":"同步正常。"}}]}
```

事项随后改成已完成时，事件只带事项 ID 和新的状态 ID。

```json
{"cursor":"g7:302","events":[{"type":"board.patch","id":42,"set":{"status":"done"}}]}
```

| 事件 | 负载 |
|---|---|
| `message.add`、`message.patch` | `{session,message,attention?}`，提交或修订一条正式消息。列表和详情使用同一条本地记录。已打开会话同时在看板中时也只发一个消息事件。短回复在同一笔本地事务里更新预览、排序和未读状态。自己发出的消息只更新预览和排序。 |
| `board.add`、`board.patch`、`board.remove` | `{row}`、`{id,set}`、`{id}`。新事项、修改字段、移除事项。置顶变更只更新 `pin`，取消置顶发 `pin:null`。 |
| `session.patch`、`read.changed` | `{session,set}`、`{session,seq,manualUnread?}`。运行状态、等待处理的原因、已读位置等。读位置单调前进，手动标未读单独记录。 |
| `inbox.patch`、`inbox.remove`、`inbox.badge` | `{id,set}`、`{id}`、`{unread}`。已缓存的待处理记录可就地更新，移入或移出已处理桶只发变更和计数。 |
| `task.patch`、`task.remove` | `{id,set}`、`{id}`。任务状态、执行时间或删掉的 ID。未加载任务详情时按需读取。 |
| `config.changed`、`sessions.changed` | `{scope,rev}`。刷新相应缓存时使用条件请求。已归档的侧栏会话列表在用户打开后读取。 |
| `routes.changed` | `{addresses,relay?}`，电脑同步可用地址。删除公网地址时从 `addresses` 移除，停用 Relay 时传 `relay:null`。 |
| `send.changed` | `{session,requestId,state,entry?,code?}`。用于将待发送记录与电脑已接收、已取消或已写入会话的结果对齐。 |
| `timeline.changed`、`queue.changed`、`interaction.changed` | `{upsert?,remove?}`。分别装历史条目、队列项和交互项的必要信息。只出现在当前监听的 `watch` 批次中。 |

电脑端给已提交变更编排顺序，快照和游标一起取得。续读记录有容量上限，正文通过消息引用读取。响应最多 32 KiB 未压缩 JSON，积压时用 `more:true` 立即续取。App 只在本地游标仍与本次请求一致时提交这一批，消息、看板变更和新游标在一笔事务里落库。游标缺口返回 `409 {"code":"SYNC_RESET"}`，App 重建看板快照并保留原 ID 的消息。APNs 用于唤醒和通知，扩展与主 App 共用已提交的本地游标。

同一次响应可附 `watch:{id,rev,events?,live?}`，包含打开会话后才需要的详情和实时草稿。待看的会话只存在于侧栏时，其消息也使用同一种 `message.add`，通过 `watch.events` 送达。App 应用后把 `rev` 作为下一次的 `watchRev`，过期时只重新打开会话。`live` 形如 `{rev,entry,from,text}`。`from` 是追加位置，缺少前段时加 `replace:true` 接收一份有界的草稿并从 `from` 合并。最终消息提交后走 `message.add`，电脑能确认已收到的草稿前缀逐字节相等时只传剩余部分。需要校正内容时返回正式记录，手机按消息 ID 合并。

### 3.3 点进聊天，只补缺的正文

正式消息以 `(电脑, session, id)` 保存一份，`rev` 区分正文修订，电脑重启后仍可识别同一版本。`seq` 是会话内的位置。`Message` 包含 `id`、`seq`、`rev`、`role`、`at`、`text`，按需附带 `turn`、`attachments` 引用和发送时的 `requestId`。正文用 `from` 和 `next` 标明分段的 UTF-8 字节位置。`from` 缺省从首字节开始，连续收齐至末段且省略 `next` 表示这一版正文已齐。列表从这份消息生成预览，详情从同一条记录读取。

事件中的 `text` 初段按 **2 KiB 编码后的 JSON 字符串**封顶，包含引号和转义，切在 Unicode 字符边界。长回复在打开会话时续取后半段。手机用 `have:[{id,rev,bytes}]` 报告已存部分。`bytes` 是解码后、从头连续保存的 UTF-8 正文字节数。版本和偏移匹配时从 `bytes` 开始续传。需校正版本或偏移时，从首字节发该版本的正文。

手机已经通过上面的事件收到「同步正常。」。打开该会话时发送 `POST /sessions/baf962ec-cb38-40fb-9d6c-410981000042:open`。

```json
{"have":[{"id":"m101","rev":1,"bytes":15}]}
```

示例窗口里只有这一条消息，详情返回历史中的引用和当前监听的数据。正文已经在手机，直接显示。

```json
{"watch":"w1","through":101,"entries":[{"kind":"message","id":"m101","seq":101,"rev":1}]}
```

- `/sessions/{s}:open` 的 `have` 最多 40 项，优先最近窗口。详情先于事件拿到消息时，在补事件的 `sync` 请求附 `have:{session,messages:[{id,rev,bytes}]}`。切换监听时先停旧轮询，再从实际已提交的位置开始，减少详情与事件并发下载。未确认的批次可重投，手机按消息 ID 和修订合并。
- 历史窗的 `through` 和 `before` 管理聊天分页，独立于看板的 `cursor`。断开后从事件位置续读，往上滚动才读旧历史。工具行含调用名称、简短描述和定位 ID，点开后才读输入输出。历史记录分为消息、工具、命令、摘要、通知、文件、代码变更、交接和卡片，按 `seq` 排序。
- 已打开且显示过的正文继续作为本地缓存。换协议、清理本地缓存、会话历史重建或消息修订时，按当时缺失的数据补齐。排队中的发送以请求 ID 对上正式消息和 ACK，让一条发送只显示一份。

### 3.4 配置值单独读取

`GET /config/statuses` 返回这台电脑实际设置的状态定义。原生三分段始终固定。状态表用于「状态」高级筛选、改状态和状态设置项。原生结构先显示，缺值的控件可以等取到对应配置后再选。

```json
{"items":[{"id":"in_progress","name":"进行中","type":"in_progress","color":"#3b82f6"},{"id":"done","name":"已完成","type":"done","color":"#22c55e"}]}
```

响应带 `ETag`。手机按电脑、配置种类和语言缓存，下次附 `If-None-Match`，版本相同返回 `304`。电脑改变配置时发 `config.changed`（如 `{"type":"config.changed","scope":"statuses","rev":"s9"}`）。下一次使用对应配置时更新，正在用该表的页面可以立即请求。标签、项目、模型、权限和导航也使用条件读取。状态名称、颜色、图标进度和是否默认，都与会话行的 `status` ID 分开。

### 3.5 字节预算

以下是紧凑 UTF-8 JSON 的正文大小，HTTP 头和压缩单独计量。v1 是此前用同一条示例事项走当前打包逻辑测得的直连响应，v2 按本稿结构编码。

| 场景 | v1 样例 | v2 样例 |
|---|---:|---:|
| 事项状态改成已完成 | 1,200 B | 85 B |
| 1,500 个汉字的新回复，首页收到消息 | 5,736 B，含全文 | 2,267 B，含前 2,046 B 正文 |
| 点进上面的长回复，已存部分之后的正文字节 | 可再次传整段 4,500 B 正文 | 剩余 2,454 B 正文，另加详情和必要历史 |

上面的简单事件达到可展示的字节即落库，普通短消息正文发一次就够。首次目录每页和同步批次以 32 KiB 未压缩为预算，聊天历史每页默认 20 条、最多 40 条，以 64 KiB 未压缩为预算。更大的正文、工具详情、代码差异按游标继续。流量验收按相同场景记录列表、消息、配置、历史各自的条数和上线前后的真实传输字节。历史 166 KB 是接口总量，无法按字段回溯。

## 4. 字段类型速查

表中的 `{a,b?}` 以 `?` 表示可省略的字段。`{s}` 指路径里的 `session`，`{issue}` 指数字事项 ID。动作路径里的 `:open` 等是字面路径后缀。`204` 代表成功且没有响应体。复杂记录的业务值沿用同一桌面处理器的枚举和校验。

| 类型 | 字段 |
|---|---|
| `SessionRow` | `{id,title,workspace?,agent?,run?,archived?,pin?,updated?}`。侧栏只用摘要。详情另带 `model`、`effort`、`permission`、`agentPreset`、`speed` 等可选选择值。 |
| `TimelineEntry` | 消息用 `{kind:"message",id,seq,rev,role?,at?,text?,from?,next?,turn?,attachments?}`。同一版本已经持有时可只返回引用。工具用 `{kind:"tool",id,seq,turn?,name,description?,state}`。其他类型用 `{kind,id,seq,at?,turn?,data}`，`data` 是该类型可展示的字段。 |
| `ChatWindow` | `{watch?,through,before?,entries,run?,turns?,queue?,interactions?,live?}`。`turns` 只带轮次和开始/结束时间、结果标记。队列带条目 ID、预览和调度方式。待处理交互带现有问题和选项、审批 ID 和必要属性。 |
| `AttachmentRef` | `{id,kind,name?,mime?,bytes?,width?,height?}`。带序号的会话事件或事项关联用于鉴权。视频短期票据由媒体端点单独发。 |
| `Issue` | `{id,title,ref?,description?,session?,status,statusType?,agent?,project?,labels?,priority?,due?,created?,updated?,parent?,children?,source?}`。详情的 `children` 是精简事项数组，看板行的 `children` 是计数。创建传 `fields`，更新传改变的字段。 |
| `InboxRow` | `{id,rev,collector,title,preview,at,state,read}`。详情在此基础上按需给 `text`、结构化会话 `messages`、`draft`、来源和关联事项。 |
| `TaskRow` | `{id,rev,title,agent,state,nextAt?,session?,updated?}`。详情附 `{prompt,model?,project?,target,schedule,origin}`。`target.mode` 为 `reuse`、`new` 或 `existing`。`schedule` 按现有 `kind`、`timezone`、时间、日期、星期或表达式等字段校验。 |
| `Status`、`Label`、`Project` | 状态 `{id,name,type,color?,progress?,default?,description?,archived?}`。标签 `{id,name,color}`。项目 `{id,name}`，实际路径仅在项目操作需要时读取。项目 ID 映射已有工作区或已保存项目身份，保留未注册为工作区的现有事项项目。 |
| `SearchHit` | `{kind,id,title,snippet?,at?,session?,seq?,model?}`。保留跳转所需的来源 ID。每种搜索分开分页。 |

## 5. 手机接口逐项审阅

### 5.1 看板、事项、收件箱、搜索

| v1 RPC | v2 请求 | 响应及行为 |
|---|---|---|
| `board.list` | `GET /board/snapshot?after&limit`、`POST /sync {cursor}` | `{cursor,rows,next?}` 建立目录，日常从事件中更新。 |
| `board.pin` | `PATCH /board/rows/{id}/pin {pinned}` | `{pin}`，取消时 `pin:null`。 |
| `board.read` | `PATCH /sessions/{s}/read {seq,manualUnread?}` | `{seq,manualUnread?}`。精确到可读位置。 |
| `issue.get` | `GET /issues/{issue}` | `Issue`。 |
| `issue.delete` | `POST /issues/{issue}:preview-delete {}`、`DELETE /issues/{issue}` 携带 `Dudu-Confirmation` | `{confirmation,expiresAt,effects}` → `204`。保留关联会话处置及二次确认。 |
| `issue.update` | `PATCH /issues/{issue} {title?,status?,priority?,due?,labels?,project?}` | `{id,rev?}`，订阅收到字段变化。 |
| `issue.assign` | `POST /issues/{issue}:assign {agent,project,model?,effort?}` | `{id,session?}`。复用已有关联和现有分配规则。 |
| `issue.open` | `POST /issues/{issue}:open {}` | `{session}` 或 `{session:null}`。保留显式打开并恢复到 DSH 侧栏的行为。 |
| `issue.pick` | `GET /issues?scope=open&withSession&after&limit` | `{items:[IssueSummary],next?}`。精简行 `{id,title,ref?,session?,agent?,project?}`。 |
| `issue.options` | `GET /config/statuses`、`/config/labels`、`/config/projects` | 各自 `{items}` + `ETag`。附件、可用模型相关信息见连接权限和模型目录。 |
| `issue.models` | `GET /config/models?agent&project` | 条件读取 `{items:[{id,name,provider,efforts?,defaultEffort?}]}`。 |
| `issue.parents` | `GET /issues?scope=parents&q&after&limit` | `{items:[IssueSummary],next?}`，沿用父事项约束。 |
| `issue.project.create` | `POST /projects {name?,path}` | `Project`。只执行现有项目建档动作。 |
| `issue.label.create` | `POST /config/labels {name,color}` | `Label`，配置版本递增。 |
| `issue.create` | `POST /issues {fields:{title,description?,status?,priority?,due?,labels?,project?,agent?,parent?,model?,effort?},record?,uploads?}` | `{id,session?,attachmentsFailed?}`，保留收件箱来源和图片的关联结果。 |
| `inbox.list` | `GET /inbox?state&collector&after&limit`、`GET /inbox/counts` | `{items:[InboxRow],next?,total}` 或 `{unread,pending}`，按页条件读取。收集器名称取配置。 |
| `inbox.get` | `GET /inbox/{id}` | `InboxRow` 与其详情字段。 |
| `inbox.read` | `PATCH /inbox/{id}/read {rev}` | `{id,rev,unread}`，确认手机实际展示的修订。 |
| `inbox.mark` | `POST /inbox:mark {ids,action}` | `{changed}`，`action` 为 `done`、`delete` 或 `restore`。 |
| `inbox.share` | `POST /inbox:share {ids,issue,to}` | `{changed,issue}`，`to` 为 `issue` 或 `session`。 |
| `inbox.complete` | `POST /inbox/{id}:complete {}` | `{started}`，执行用户主动提出的补全。 |
| `inbox.forward` | `POST /inbox:share {ids,issue,to:"session",note}` | `{changed,issue}`，保留留言和来源。 |
| `search.query` | `POST /search {q,scope,filters?,state?,collector?,after?,limit?}` | `{items:[SearchHit],next?}`。`scope` 可选 `sessions`、`inbox`、`tasks` 或 `all`。`all` 返回按域分组的短预览页，后续页指定域。 |

### 5.2 会话、输入和详情

| v1 RPC | v2 请求 | 响应及行为 |
|---|---|---|
| `workspace.list` | `GET /workspaces?after&limit` | `{items:[{id,name}],next?}` + `ETag`，会话目录另取。 |
| `workspace.rename` | `PATCH /workspaces/{id} {name}` | `{id,name}`。 |
| `workspace.delete` | `DELETE /workspaces/{id}` | `204`，保留原工作区移除语义和权限。 |
| `session.list` | `GET /sessions?workspace&scope&after&limit` | `{items:[SessionRow],next?}` + `ETag`，`scope=active` 或 `archived`。 |
| `session.summary` | `GET /sessions/{s}` | `SessionRow` 和当前选择值。 |
| `session.search` | `POST /search {q,scope:"sessions",filters?,after?,limit?}` | 会话 `SearchHit` 及跳转位置。 |
| `session.create` | `POST /sessions {workspace?,agentPreset?,model?,effort?,reuse?}` | `{id}`，保留显式复用空会话。 |
| `session.open` | `POST /sessions/{s}:open {anchor?,have?,subagent?,follow:false}` | `ChatWindow`，一次读取。 |
| `session.watch` | `POST /sessions/{s}:open {anchor?,have?,subagent?,follow?}` | `ChatWindow`。`follow` 缺省为 `true`，从 `sync` 中继续。 |
| `session.unwatch` | `DELETE /watches/{id}` | `204`，只撤销相应的临时监听。 |
| `session.read` | `PATCH /sessions/{s}/read {seq,watch?,stream?}` | `{seq,manualUnread?}`。需要确认实时已读时，`stream` 带轮次、步骤和实际看到的版本位置。 |
| `session.send` | `POST /sessions/{s}/messages {text?,uploads?}` | `202 {requestId}`，沿用手机设置和 DSH 的排队/插入行为。 |
| `session.queue.update` | `PATCH /sessions/{s}/queue/{id} {action,text?}` | `204`，`action` 为 `edit`、`remove` 或 `steer`。 |
| `session.page` | `POST /sessions/{s}/timeline:page {before,have?,limit?,watch?}` | `{entries,before?,through,turns?}`。 |
| `session.tool` | `GET /sessions/{s}/tools/{id}?part&after&watch` | `{name,description?,text,next?}`。`part` 为 `input` 或 `output`，按需翻页。 |
| `session.changes` | `GET /sessions/{s}/changes/{seq}?watch&after` | `{items:[{id,path,kind,added?,removed?}],next?}`。 |
| `session.diff` | `GET /sessions/{s}/changes/{seq}/files/{id}?watch&after` | `{path,text,next?}`。文件必须存在于这次变更。 |
| `session.file` | `GET /sessions/{s}/delivered/{id}?watch` | HTTP 文件流。ID 绑定到本会话的产物或交付事件。 |
| `session.fork` | `POST /sessions/{s}:fork {seq,watch}` | `{id}`，复用现有从消息分叉的校验。 |
| `session.performance` | `GET /sessions/{s}/performance?turn&seq&watch` | `{durationMs?,tokens?,cost?,model?,turn?}`，按当前会话或经校验的轮次读取。 |
| `session.team` | `GET /sessions/{s}/team?subagent` | `{members:[{id,name,agent?,run?,subagent?}],tasks:[{id,title,state,owner?}]}`。 |
| `session.jobs` | `GET /sessions/{s}/jobs?after` | `{items:[{id,title,state,start,end?,detail?}],next?}`。 |
| `session.job.output` | `GET /sessions/{s}/jobs/{id}/output?after` | `{text,next?}`，用现有会话归属校验和有界输出。 |
| `session.job.stop` | `POST /sessions/{s}/jobs/{id}:stop {}` | `204`。 |
| `question.answer` | `POST /sessions/{s}/questions/{id}:answer {answers,watch}` | `204`，按当前提问和选项 ID 校验。 |
| `approval.respond` | `POST /sessions/{s}/approvals/{id}:respond {decision,watch,answers?}` | `204`，沿用审批和计划审阅授权。 |
| `session.stop` | `POST /sessions/{s}:stop {}` | `204`。 |
| `session.rename` | `PATCH /sessions/{s} {title}` | `{id,title}`。 |
| `session.unarchive` | `PATCH /sessions/{s} {archived:false}` | `{id,archived}`。 |
| `session.archive` | `PATCH /sessions/{s} {archived:true}` | `{id,archived}`。 |
| `session.pin` | `PATCH /sessions/{s}/pin {pinned}` | `{pin}`。DSH 侧栏的置顶，区别于首页事项的置顶。 |
| `session.configure` | `PATCH /sessions/{s}/settings {model?,effort?,permission?,agentPreset?}` | `{model?,effort?,permission?,agentPreset?,speed?}`，返回电脑当前选择。 |
| `session.codexSpeed` | `PATCH /sessions/{s}/settings {speed,model}` | `{speed}`。 |
| `session.command` | `POST /sessions/{s}/commands {name,argument?}` | `{id?,status,text?}`。复用已注册且授权的会话命令。 |
| `session.attachment` | `GET /sessions/{s}/attachments/{id}?watch` | HTTP 文件流，按消息里的附件引用获取。视频可申请媒体票据。 |
| `files.list` | `GET /sessions/{s}/files?path&after` | `{items:[{name,kind,bytes?,updated?}],next?}`，根目录从会话的授权工作区解析。 |
| `files.read` | `GET /sessions/{s}/files/content?path&after` | `{name,text,next?}`，保留工作区路径和类别校验。 |
| `file.upload` | `POST /sessions/{s}/uploads`，文件流加类型和文件名 | `{id,kind,name,bytes}`，返回后通过引用发送。 |

补充两个正文接收接口。`GET /sessions/{s}/messages/{id}?rev&from` 返回对应 `Message` 的一段。`POST /messages:fetch {items:[{session,id,have?}]}` 批量取初始目录中确需显示的消息，返回 `{items:[{session,message}],next?}`，续页传 `after`。这两处和 `sync`、`session:open` 共用正式消息的编码和 byte offset 规则。

### 5.3 嘟嘟、任务、配额和目录

| v1 RPC | v2 请求 | 响应及行为 |
|---|---|---|
| `assistant.open` | `POST /assistant:open {}` | `{session}`，同一台电脑的同一个嘟嘟会话。 |
| `assistant.skills` | `GET /assistant/skills?after` | `{items:[{name,description}],next?}` + `ETag`，只列此会话可调用技能。 |
| `assistant.recipients` | `GET /assistant/recipients?q&after` | `{items:[{id,ref?,title,agent?,project?,session?}],next?}`。 |
| `assistant.forward` | `POST /assistant:forward {issue,session?,text,uploads?,retryEntry?}` | `{delivery,entry?,issue?}`，保留目标校验和发送结果。 |
| `assistant.card` | `POST /assistant/cards {kind,since?}` | `{id?}` 或 `204`，`kind` 为 `todo`、`info`、`task`。 |
| `assistant.hide` | `POST /assistant/messages:hide {seqs}` | `204`，保留现有仅对展示隐藏的语义。 |
| `assistant.todos` | `GET /assistant/todos?after` | `{items:[IssueSummary],total,next?}`。 |
| `assistant.reply.read` | `GET /issues/{issue}/reply?session&before` | `{session,entries,before?,queue?}`，校验事项绑定，独立于当前聊天监听。 |
| `assistant.reply.image` | `GET /issues/{issue}/reply/attachments/{id}?session` | 所属回复的图片流。 |
| `tasks.list` | `GET /tasks?state&q&session&after&limit` | `{items:[TaskRow],next?}`，列表只带摘要。 |
| `tasks.get` | `GET /tasks/{id}` | `TaskRow` 与其详情字段。 |
| `tasks.create` | `POST /tasks {title,prompt,agent,model?,project?,target,schedule}` | `{id,rev}`。 |
| `tasks.update` | `PATCH /tasks/{id} {rev,set}` | `{id,rev}`，`set` 是任务可编辑字段。 |
| `tasks.pause` | `PATCH /tasks/{id} {rev,set:{state:"paused"}}` | `{id,rev,state}`。 |
| `tasks.resume` | `PATCH /tasks/{id} {rev,set:{state:"active"}}` | `{id,rev,state,nextAt?}`。 |
| `tasks.duplicate` | `POST /tasks/{id}:duplicate {rev}` | `{id,rev,state}`，新任务按现有规则为暂停。 |
| `tasks.delete` | `DELETE /tasks/{id}`，`If-Match` 带任务修订 | `204`。 |
| `tasks.run` | `POST /tasks/{id}:run {rev}` | `202 {id,run}`。 |
| `tasks.history` | `GET /tasks/{id}/runs?before&limit` | `{items:[{id,seq,state,start?,end?,session?,error?}],next?}`。 |
| `tasks.options` | `GET /config/task-agents`、`/config/projects`、`/config/models?agent&project`、`/sessions?workspace` | 选择执行者、项目、模型和已有会话时分别读取。`/config/task-agents` 返回 `{items:[{id,name,available}],timezone}`。 |
| `quota.get` | `GET /quota`、`POST /quota:refresh {}` | `{items:[{id,windows}],at?,refreshing?}`，复用电脑缓存及现有查询节流。 |
| `catalog.get` | `GET /config/models`、`/config/permissions`、`/config/agent-presets`、`/config/commands?session` | 各自 `{items}` + `ETag`。权限与 Agent 预设提供 `{id,name,description?}`，命令提供 `{name,description?,argument?}`。 |
| `navigation.get` | `GET /navigation?scope`、`GET /navigation/icons/{id}` | `{items:[{id,title,kind,target?,icon?}]}` + `ETag`。仅取 DSH 动态登记项。原生固定入口和常用图标由 App 提供，自定义图标按需获取。 |
| `plugins.list` | `GET /plugins?after` | `{items:[{id,name,module,enabled,description?}],next?}`。复杂管理仍用授权的 DSH 网页。 |
| `schedule.list` | `GET /tasks`；用 `POST /pages:open` 打开 DSH 自动化任务 | 嘟嘟任务使用 `TaskRow`，DSH 自己的定时任务由其页面读取。 |

### 5.4 设置、通知和网页

| v1 RPC | v2 请求 | 响应及行为 |
|---|---|---|
| `settings.page` | 原生固定页面 + 下表的资源 | 旧页面布局格式保留在 v1。v2 页面直接取值。 |
| `settings.data` | 下表的分域读取 | 返回对象、列表或状态值。 |
| `settings.act` | 下表的分域写操作 | 返回受影响的值、ID 或 `204`。 |
| `notifications.state` | `GET /notifications` | `{configured,enabled}`。 |
| `notifications.register` | `PUT /notifications/device {token,environment}` | `204`，绑定当前配对身份。 |
| `notifications.unregister` | `DELETE /notifications/device` | `204`。 |
| `web.open` | `POST /pages:open {kind,target?,session?}` | `{id,url}` 与页面作用域的 HttpOnly Cookie。沿用目标白名单和页面鉴权。 |
| `web.resource` | `GET /ui/{page}/…` | 已有页面内资源响应，用页面 Cookie 鉴权。 |
| `web.invoke` | `POST /ui/{page}/rpc {method:"web.invoke",params:{endpoint,args}}` | 页面白名单内动作的结果，凭页面 Cookie 和同源校验执行。 |
| `web.close` | `DELETE /pages/{id}` | `204`，校验页面归属并释放会话。 |
| `web.stream.open` | `POST /ui/{page}/rpc {method:"web.stream.open",params:{endpoint,args}}` | `{streamId}`，绑定页面会话。 |
| `web.stream.next` | `POST /ui/{page}/rpc {method:"web.stream.next",params:{streamId}}` | `{streamId,items,done,ok?}`，按现有页面流契约续读。 |
| `web.stream.close` | `POST /ui/{page}/rpc {method:"web.stream.close",params:{streamId}}` | 释放页面所属流。 |

设置资源按现有八个原生分区逐项列在这里。`GET` 只取对应的值。菜单、表单、按钮、返回和提示都由原生代码处理。

| 分区 | v2 读取及响应 | v2 写操作及响应 |
|---|---|---|
| 通用 | `GET /settings/general` → `{projectFolder?,isDefault?,deepSleep,lastIssueTidyAt?}`。`GET /assistant/settings` → `{model?,effort?,permission?}` | `PATCH /settings/general {deepSleep}` → `{deepSleep}`。`PATCH /assistant/settings {model?,effort?,permission?}` → 当前选择。 |
| 状态 | `GET /config/statuses?archived` → `{items:[Status]}`。`GET /issues/status-counts` → `{counts}`，设置页按需读计数 | `POST /config/statuses {name,category,color?,description?,progress?}` → `Status`。`PATCH /config/statuses/{id} {name?,color?,description?,progress?,default?}` → `Status`。`PUT /config/statuses/order/{category} {ids}`、`POST /config/statuses/{id}:remove {replacement?}` → `204`。 |
| 连接器 | `GET /connectors?after` → `{items:[{id,name,kind,state,custom?,usedBy?}],next?}`。`GET /connectors/{id}` → 对应详情。`GET /config/connectors` → `{items:[{id,name,kind,group?,description?}]}` | `POST /connectors:recognize {text}` → `{kind,name?,count?,auth?}`。`POST /connectors {text,name?,token?,env?}` → `{id,state}`。`PATCH /connectors/{id} {name?,text?}` → `{id,state}`。`DELETE /connectors/{id}` → `204` 或带使用者 ID 的冲突。`POST /connectors/{id}:connect`、`:authorize`、`:retry`、`:cancel`、`:signin`、`:signin-finish` → `{state,url?,code?,tools?}`，登录结束传 `{url}`。 |
| 收集器 | `GET /collectors?after` → `{items:[{id,name,connector,frequency,notify,lastRead?}],next?}`。`GET /collectors/{id}` 可带 `prompt` | `POST /collectors {name,connector,frequency,prompt,notify?}` → `{id}`。`PATCH /collectors/{id} {name?,connector?,frequency?,prompt?,notify?}` → `{id}`。`DELETE /collectors/{id}` → `204`。 |
| 规则 | `GET /rules` → `{items:[{name,rev,exists}]}`。`GET /rules/{name}` → `{text,rev}` | `PATCH /rules/{name} {text,rev}` → `{rev}`，规则名和写入位置沿用现有权限。 |
| 记忆 | `GET /memory/records?after` → `{items:[{id,text,since,status}],next?}`。`GET /memory/reviews?after` → `{items:[{id,at,counts}],next?}` | `PATCH /memory/records/{id} {text}` → `{id}`。`DELETE /memory/records/{id}` → `204`。 |
| 技能 | `GET /skills?after` → `{items:[{name,description}],next?}`。`GET /skills/{name}` → `{name,text}` | `DELETE /skills/{name}` → `204`。 |
| 供应商 | `GET /providers` → `{items:[{id,name,enabled,state,version?,reason?}]}`。`GET /providers/{id}` → 该供应商的配置值和运行状态 | `POST /providers:refresh {}` → `{items}`。`PATCH /providers/{id} {enabled?,path?,env?}` → `{id,state,enabled}`。 |

### 5.5 二进制和非 RPC 路径

| 现有路径 | v2 客户端的路径 | 数据 |
|---|---|---|
| `POST /api/v1/request` | 第 5.1–5.4 节的具体资源和操作 | 业务数据直接返回，RPC 信封用于 v1。 |
| `POST /api/v1/events` | `POST /api/v2/sync` | 按保存的游标读取事件，见第 3.2 节。 |
| `POST /api/v1/disconnect` | `POST /api/v2/disconnect` | 结束本连接。 |
| `POST /api/v1/file/upload` | `POST /api/v2/sessions/{s}/uploads` | 文件流，`Content-Type` 和 `Content-Disposition` 传类型与文件名，返回上传引用。 |
| `issue.create` 内嵌的图片 | `POST /api/v2/issues/uploads` | 图片流 → `{id,kind,name,bytes}`，创建事项传 `uploads`。引用与设备、上传用途和有效期绑定。 |
| `POST /api/v1/file/video` | `POST /api/v2/media/video:resolve` | `{session,seq,attachment?,source?}` → `{id,mime,bytes?,width?,height?,duration?,cover?}`。`id` 是与来源绑定的视频引用。 |
| `POST /api/v1/file/video/cover` | `GET /api/v2/media/video/{id}/cover` | 图片流。`id` 来自已验证的视频引用。 |
| `POST /api/v1/file/video/stream` | `POST /api/v2/media/video/{id}:ticket` | `{url,expiresAt}`。票据只用于这段视频，沿用有效期和大小策略。 |
| `GET` / `HEAD /api/v1/file/video/stream/{ticket}` | `GET` / `HEAD /api/v2/media/stream/{ticket}` | 支持 `Range` 的视频流。 |
| `POST /web/open`、`/ui/…` | `POST /api/v2/pages:open` 后使用现有 `/ui/…` | 页面、脚本、资源和页面动作继续走页面范围内的会话。 |

传输权限依照当前配对、会话和 Relay 模式。普通 Relay 传文字，白名单的完整权限可发送和查看图片、视频、文件和页面。v2 新路径在 Go Relay 的入口、Desktop 隧道客户端和原生服务端都做同样的认证、路径、流量和大小检查。保留已有的带宽规则，并按文件类别区分上传、视频票据和普通 JSON。

## 6. 边界和交付验收

| 接口面 | v2 中的角色 |
|---|---|
| Desktop 的 `/api/dudu/*` | DSH 本机面板、Desktop 集成及管理面。主要包括 `issues`、`inbox`、`tasks`、`dashboard`、`assistant`、`providers`、`sessions`、`projects`、插件更新、配对和 Relay 开关。手机 v2 的同义操作复用对应业务处理器，授权仍来自各自入口。面板保持现有路径。 |
| `/ui/*`、页面 RPC 与页面流 | 原生复杂页面使用独立的页面会话。原生 JSON 同步在 `/api/v2`，网页现有动作由页面白名单逐项授权。 |
| Relay 根域 `POST /v1/tunnel`、`/healthz`、`/metrics` 与管理员命令 | 继续负责电脑登记、转发和运维。增加隧道能力声明及明确的 v2 路径分类。手机 API 版本窗口与隧道协议版本各自独立。 |

建议先上 Desktop 和 Relay 的双协议支持，再发布 iOS 和 Android。验收用现有发版契约校验旧 App 的 v1 路径及形状，用同一组 v2 样例校验 Swift、Kotlin 和 Desktop。兼容用例覆盖 v2 连 v1、v22 连 v17、v22 连 v16、插件仅提供超出手机窗口的 v1 和新版、协议可连但缺少可选功能、电脑版本足够但旧 Relay 只通 v1、认证失败及网络超时。同步用例覆盖已有配对、断线续读、写操作重试、短回复跨页面正文只传一次、长回复续取、配置未变返回 `304`、事项状态事件只带改过的字段。

现有接口清单来自 [手机 RPC 白名单](/Users/liulianfuren/Code/dudu/host/native-bridge.mjs:64)、[HTTP 路由](/Users/liulianfuren/Code/dudu/host/native-server.mjs:18)、[设置读写](/Users/liulianfuren/Code/dudu/host/native-settings.mjs:690) 和 [Desktop 路由注册](/Users/liulianfuren/Code/dudu/host/dudu-plugin/index.mjs:119)。
