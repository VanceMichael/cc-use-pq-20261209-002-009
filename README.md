# 借展藏品状态交接台

展出馆记录借展物件的入馆和撤展状态。任一必测部位的变化超出约定容差时，出借机构须先复核，实物才能归还。系统同时保存原始检查包、处理记录和已签发的馆际凭据，收件方可在离线环境查看并核对。

## 本地启动

需要 Node.js 22.15 或更新的 Node.js 22 版本。装好锁定依赖后执行 `npm test`，或执行 `npm run build && npm run demo` 体验完整流程（潮湿区驻留流程用 `npm run build && npm run demo:transit`）。演示用虚构场馆和借展记录，在回环地址启动。

将双方约定的 32 字节校验密钥以十六进制形式赋给 `DESK_KEY`，只在受信任的场馆工作人员之间保存。`DESK_DATABASE` 默认为 `collection.sqlite`，`DESK_PORT` 默认为 8080。构建后用 `npm start -- serve` 启动，服务仅监听回环地址。机构和复核员标识由本地操作员登记并确认。

## 借展办理

1. 向 `POST /institutions` 发送 JSON，字段 `id` 和 `displayName` 分别填写机构标识和名称。
2. 在 `POST /instruments` 登记设备机构、仪器编号、校准有效期和值域。字段为 `id`、`institution`、`validFrom`、`validUntil`、`widthMax` 和 `moistureMax`。有效期含起点，排除终点。
3. 在 `POST /loans` 登记借展物件。字段为 `id`、`label`、`owner`、`host`、`createdAt`、`dueAt` 以及 `zones`。每条区域规则包括 `zone`、`metric`（`width` 或 `moisture`）和非负整数 `tolerance`。时间用 Unix 毫秒，宽度用微米，潮湿度用千分之一百分点。
4. 用 `application/octet-stream` 向 `POST /surveys` 上传检查包。每项必测区域和指标恰好出现一次。同一物件的返程检查按实际观察时间递增。原字节重投返回已有记录及该记录当前评价，同编号但字节不同的资料会被拒收。
5. 返程进入隔离时，通过 `POST /surveys/{id}/clearance` 记录出借馆检查员的处置。提供 `reviewer`、`institution`、`evidence` 和 `decidedAt`。决定只作用于最新一次受到隔离的检查，之后重新测量会重新判断。
6. 向 `POST /handoffs` 发送 `id`、`objectId`、`surveyId`、`from`、`to`、`issuedAt` 和 `seal`，收取二进制凭据。发件方是当前保管机构，收件方是出借机构，办理时间介于最后一次有效证据和借期截止之间。相同请求的重试返回相同字节。

`GET /loans/{id}` 显示保管方、检查记录及交接。`GET /loans` 可按阶段 `stage`、期限 `before` 筛选，并使用 `limit` 和排他的物件编号 `after` 翻页。`GET /loans/{id}/history` 可按事件序号查询。到 `/surveys/{id}/packet` 和 `/handoffs/{id}/receipt` 下载原始二进制凭据。

## 离线核验

使用 `npm start -- inspect-survey PACKET` 检查测量包并查看读数。`npm start -- verify RECEIPT` 用 `DESK_KEY` 核验已发交接。双方提供入馆和返程两份测量后，可运行 `npm start -- check-pair RECEIPT ARRIVAL RETURN` 检查两份资料是否支持回执里的比较，发现不一致时退出码为 2。回执通过指纹绑定返程包；单独提供的入馆包以交接方保存的原始资料为准。

## 包格式

包头使用小端序并包含用途、记录数和正文大小，每条内层记录有独立长度。读取时检查总长度、校验值、各个字段的范围和正文剩余字节。检查包的摘要用于发现损坏，交接回执另带带密钥的校验码。无法识别的版本、非 UTF-8 文本、长度矛盾、重复测量和尾部多余字节会被拒绝。协议定义和演示场景中可查询各字段的结构。

## 撤展潮湿区驻留与仓位签收

同一批展品撤展时先穿过临时潮湿区，再送入较干的库房。收件台不再只凭抵达后的一个湿度读数：多台随车记录器提交的时间片段按批次汇总，重叠覆盖取并集（重复记录不重复计驻留），断开的区段允许晚些补交。入库工作人员按每件展品所分配仓位的规则，得到三种结论之一：`accept` 可以签收、`supplement` 需要补证（含过接收时限后的重新确认）、`dispose` 留待处置。

时间一律 Unix 毫秒。仓位规则字段：`id`、`displayName`、`maxContinuousMs`（允许的最长连续潮湿暴露，超过即 `dispose`；恰好等于上限放行）、`receiveTimeoutMs`（抵达干库后完成签收的时限，`null` 表示不设；评估时刻晚于 `arrivedAt + receiveTimeoutMs` 即过期）、`receiptHumidityMax`（收件点湿度参考上限，仅作对照，单点读数正常永远不能抵消驻留违规）。运输批次字段：`id`、`label`、`dampStartAt`、`dampEndAt`（必须严格递增，构成必须被证据覆盖的关键区间）、`arrivedAt`（收件台抵达时刻，接收时限起算点）。展品字段：`id`、`label`、`batchId`、`positionId`、`receiptHumidity`（可空）。

判定规则（`src/transit/decision.ts`，纯函数 `buildDecision`）：

1. 批次下所有**有效**片段裁剪到关键区间后合并为并集；`coveredMs` 为并集总时长，`longestContinuousMs` 为合并后最长连续段，`gaps` 为关键区间内无有效记录覆盖的缺口。
2. `longestContinuousMs > maxContinuousMs` → 阻断并判 `dispose`（已证明的超限优先）。
3. 存在 `gaps`（关键区间无法证明）→ 阻断并判 `supplement`。损坏/矛盾片段不进入并集，但在报告和判定理由中逐条列出。
4. 过了接收时限且没有时刻不早于截止点、不晚于评估时刻的重新确认记录 → 阻断并判 `supplement`，`requiresReconfirmation=true`；`POST /items/{id}/reconfirm` 登记复核员、证据和时间后，同一结论可转为可签收。
5. 其余情况 `accept`。收件点湿度异常只产生 `warn`，不单独放行或阻断驻留判定。

补交新片段后重新判定即更新**尚未签收**对象的结论；签收凭据签发后对象冻结，之后的补交不再改变旧单据。

### 潮湿区流程 HTTP

- `POST /positions`、`POST /transit-batches`、`POST /items` 分别登记仓位规则、运输批次和展品（JSON）。
- `POST /logger-packets` 以 `application/octet-stream` 上传记录器批次包；返回逐片段报告 `{report, repeated, storedSegments, duplicateSegments}`。同一 `packetId` 原字节重投返回已有报告（`repeated:true`），同编号不同字节拒收；同 `segmentId` 不同时间/指纹按冲突拒收。
- `GET /positions`、`GET /positions/{id}`、`GET /transit-batches`、`GET /transit-batches/{id}`、`GET /items`（可带 `?at=` 附带判定）。
- `GET /items/{id}?at=MS` 返回展品、批次、仓位、有效片段、各包逐片段报告、坏片段、重新确认、已发凭据和实时判定；`GET /items/{id}/decision?at=MS` 只返回判定（`at` 省略时取服务器当前时间）。
- `POST /items/{id}/evaluate`（JSON `{"at":MS}`）计算并持久化一条结论快照与 `decision-<verdict>` 事件；`GET /items/{id}/history` 分页查询该件的处理事件。
- `POST /items/{id}/reconfirm`（JSON `reviewer`、`evidence`、`decidedAt`）登记超时后的重新确认，幂等重放返回同一判定。
- `POST /acceptances`（JSON `id`、`itemId`、`signer`、`seal`、`issuedAt`）在 `issuedAt` 时刻重新计算判定；仅 `accept` 可签发，成功返回 `application/octet-stream` 签收凭据（201，同请求重试 200 且字节相同）。每件展品只能有一张有效签收凭据。
- `GET /acceptances/{id}/receipt` 下载原始凭据；`GET /acceptances/{id}` 返回库内固化的凭据 JSON；`GET /logger-packets/{id}/report` 查看逐片段识别报告；`GET /logger-packets/{id}/packet` 下载原始记录器包。

### 潮湿区流程离线 CLI

- `npm start -- inspect-logger LOGGER_PACKET`：解析记录器包并输出每条片段的 `valid`/`corrupt`/`contradictory` 状态、错误码、偏移和尽力读出的片段编号。
- `npm start -- verify-acceptance ACCEPTANCE_RECEIPT`：用 `DESK_KEY` 核验签收凭据 HMAC 与信封摘要，输出固化的仓位规则快照（含 `ruleFingerprint`）、关键时间窗、合并区间、每条片段的来源与指纹、判定理由和重新确认记录。签名或字节被改动时退出码为 1。
- `DESK_DATABASE=collection.sqlite npm start -- evaluate-item ITEM_ID AT`：不依赖密钥计算并打印该件在指定时刻的判定，供值班台离线/脚本化核对。
- 端到端演示：`npm run build && npm run demo:transit`（内存库 + 临时产物目录，并实际调用上述 CLI 复核）。

### 记录器包与签收凭据格式

记录器批次使用独立的 `CDLG` 容器（`src/protocol/logger.ts`）：固定头 `magic 'CDLG' | version u8=1 | reserved u8=0`，随后是 `packetId`、`batchId`、`loggerId`（均为 u16 长度前缀 UTF-8，上限 40 字节）、`uploadedAt`（u64 毫秒）和片段数 u16；每条帧为 `frameLength u32 | payload | sha256(payload)`，载荷含标签 `1`、`segmentId`、`startAt`、`endAt`、湿度标志与可选 u32 湿度。逐帧校验使单条片段损坏只标记该帧 `corrupt`（校验失败或解码失败），时间倒挂标记 `contradictory`（`reversed-interval`），同包其余有效片段照常入库；容器魔数、版本、帧数或帧长等结构性错误仍整体拒绝。

签收凭据复用 CDSK 信封（用途字节 `4`，记录类型见 `src/transit/acceptance.ts`）并在信封外附加 32 字节 HMAC-SHA256（密钥为 `DESK_KEY`）。身份、仓位规则快照、时间窗与度量、并集区间、片段证明链（编号/记录器/包/时间/片段指纹）、重新确认、收件湿度和判定理由分别成记录；离线核验通过后即可复核签收当时使用的全部时间与仓位依据，不依赖数据库在线。数据库版本升级到 `user_version=2`，对 v1 快照为纯增量建表迁移。
