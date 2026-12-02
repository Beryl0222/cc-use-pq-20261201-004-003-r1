# 科普问句语料编审服务

场馆编辑录入口语问句和采集来源，标注人员依同一规范给出意图及原文证据。发行人员在交付训练集和留出集前核查问法家族、近重关系和各意图覆盖。发行清单记录采用的精确修订、去重依据和导出文件摘要。

在此基础上，服务提供**去标识交付**子系统：馆员对本地合成来信标注姓名、联系方式和合用时才涉及身份的线索及其指向（访客、转述的另一位访客、同名场馆/展品/正式团体），为同一来件维护多份经另一位有权限者复核的披露稿；发行人员按每个合作方**累计已读到的字面与来源关系**逐项核定用稿、办理分批交付，并在漏遮盖或同源关系事后确认时停止相应领取、保留可办部分、诊断受限根因并用替补稿续办。合作方交付文件不含来源编号、家族、批次、分组、线索或身份簇等任何跨批次标记。

## 启动

使用 Node.js 22.13 及以上版本。开发环境需要锁文件中的 TypeScript 和 Node 类型。服务运行使用 Node 自带的 HTTP 和 SQLite。

```sh
npm run build
npm test
npm run acceptance
npm run acceptance:deid
```

验收命令启动本地 HTTP 服务和临时数据库，办理一条分歧问句，发行后重启读取语料，再撤回原件并核对下载状态。`npm run acceptance:deid` 另跑去标识主线：三条弱线索跨批次累计越阈、双稿取舍、换安全稿续办。验收使用虚构问句和临时操作员，结束时清理数据库。

本地只需确认服务能启动时，构建后直接运行 npm start。未指定操作员配置和数据库时，服务监听环回地址、使用临时内存数据库，GET /health 返回就绪状态。业务入口仍校验凭据。生产环境须提供操作员配置。

正式使用时，把操作员配置保存在项目目录外。下面生成一份仅当前系统用户可读的本地配置。使用时将每个操作员的密钥单独交给本人。

```sh
umask 077
node --input-type=module -e '
  import { randomUUID } from "node:crypto";
  const entries = [
    ["editor", "editor"], ["review-a", "reviewer"], ["review-b", "reviewer"],
    ["arbiter", "adjudicator"], ["issuer", "publisher"], ["reader", "reader"],
    ["co-a", "partner"]
  ];
  console.log(JSON.stringify(entries.map(([id, role]) => ({id, role, key: randomUUID()})), null, 2));
' > ../corpus-accounts.local.json
CORPUS_ACCOUNTS_FILE=../corpus-accounts.local.json CORPUS_DATABASE=../corpus.sqlite npm start
```

`partner` 角色用于合作方自取交付文件；其操作员编号必须与馆内登记的合作方编号一致（如上例 `co-a`），服务据此做属主隔离。

服务监听本机 `127.0.0.1`，默认端口 `8080`，可用 `PORT` 修改。请为每名操作员保留稳定且唯一的编号和角色。更换密钥时保留原编号。数据库使用本地文件，父目录应存在并可写。

## 编审

调用时带 `Authorization: Bearer` 凭据。POST 请求使用 `application/json`。除变体检查和发行预检外，POST 需要 `Idempotency-Key`。同一操作员以同一编号重试同一路径和内容时会收到原办理回执，并带 `Idempotency-Replayed: true`。需要当前状态时使用 GET。错误返回 `error`、`message` 和 `details`。JSON 请求体上限为 64 KiB。

| 操作 | 入口 | 角色 |
| --- | --- | --- |
| 创建及查询标注规范 | `POST /v1/taxonomies`，`GET /v1/taxonomies`，`GET /v1/taxonomies/{id}` | 编辑创建，编审和发行人员可读 |
| 录入问句 | `POST /v1/questions` | 编辑 |
| 查看当前或指定修订 | `GET /v1/questions/{id}?revision=1` | 编审和发行人员 |
| 列修订及提交修订 | `GET /v1/questions/{id}/revisions`，`POST /v1/questions/{id}/revisions` | 编审和发行人员可读，编辑修改 |
| 对读修订文本和历史证据 | `GET /v1/questions/{id}/comparison?from=1&to=2` | 编辑或发行人员 |
| 检查当前规范内的相似问法 | `POST /v1/variant-preview` | 编辑 |
| 获取可办理队列 | `GET /v1/review-queue` | 审阅人或裁决人 |
| 提交独立审阅 | `POST /v1/questions/{id}/votes` | 审阅人 |
| 裁决分歧 | `POST /v1/questions/{id}/decision` | 裁决人 |
| 撤回问句 | `POST /v1/questions/{id}/withdrawal` | 编辑 |
| 查问句出现在历次发行中的用途 | `GET /v1/questions/{id}/issuances` | 编辑或发行人员 |

标注规范创建后固定。规范提交 `id`、`name` 和 `intents`。每个意图提供 `id`、`name`、`description`、`required`、`permitted`，后两项分别列出必标和允许的证据类型。可用证据类型为 `subject`（被询问对象）、`requested`（询问目标）、`qualifier`（限定条件）。每份规范包含 2 至 32 个意图，各有至少一种必标证据类型。编号以小写字母开头，由小写字母、数字、短横线或下划线组成，最多 48 字符。

问句录入字段为 `id`、`family`、`channel`、`batch`、`taxonomy`、`text`、`note`。导览台、带团采集和来信分别使用 `desk`、`tour`、`inbox`。已知由同一问法改写的材料共用 `family`。问句原文最多 400 个 UTF-16 单元。规范、队列、问句发行记录和发行列表可用 `after` 和 `limit` 分页，按编号排序。修订按修订号分页。队列和发行列表可用 `taxonomy` 筛选。

审阅请求带 `version`、`revision` 和 `annotation`。纳入语料的结论示例针对原句“展柜的样品有多重？”。

```json
{
  "version": 1,
  "revision": 1,
  "annotation": {
    "outcome": "include",
    "intent": "measure",
    "spans": [{"kind": "requested", "start": 6, "end": 8, "quote": "多重"}]
  }
}
```

`start` 含起点，`end` 不含终点。可用端点以问句详情的 `boundaries` 为准。服务核对 `quote` 后规整证据两端的空白和普通标点，同时保留原文切片。同一结论内证据不可重叠。直接排除时提交 `{"outcome":"exclude","reason":"ambiguous"}`，也可使用 `out_of_scope` 或 `not_a_question`。

录入者及当前修订者无权审校该稿。两位审阅人在提交前各自只能看到已有票数，提交后可读自己的票。规整后的证据、意图和结论都一致时自动确认。分歧由第三人查看两票并提交带 `note` 的裁决。每次成功写入都会推进问句 `version`。版本过期时从详情或队列重新读。

修订提交 `version`、`taxonomy`、`text`、`note` 和 `policy`。选择 `fresh` 会开启新一轮审阅。原文归一化结果和规范都相同，且决定中的每段证据能完整投影时，`carry` 可以承接上一修订的决定。对读报告中的 `intactAt` 表示原文片段仍可定位，供编辑核查语义。变体检查请求带 `taxonomy`、`text` 和可选 `limit`，返回各候选的匹配信号及共同前后缀的原文位置。

## 发行

预检用 `POST /v1/release-plans`，提交 `taxonomy`、`holdoutPercent`（10–50）、`minPerIntent`（每侧每类最少 1–20）及 `seed`。检查范围是该规范下的当前有效问句，最多 500 条。未完成审校、同一规整问句的标签冲突或意图覆盖不足都会拦截发行。

显式问法家族、规整文本相同和保守的近重规则共同决定分组。近重依据字符对重叠、带阈值的编辑距离、数字与常见否定线索，清单保留能解释连通关系的边。被审校排除的中间问句仍可作为同组证据。标签相同的规整重样取编号最小的已纳入问句为代表。留出比例为目标值，分组和覆盖优先。当前分配有确定性的搜索预算，覆盖不足时可调整种子、目标比例或补充独立问句。

预检就绪后，发行人员向 `POST /v1/releases` 提交 `id`、`policy` 和预检的 `fingerprint`。写入前重新核对同一批输入，避免预检与正式发行之间混用修订。发行人员和读者可用 `GET /v1/releases` 及 `GET /v1/releases/{id}` 阅读清单，使用 `GET /v1/releases/{id}/rows?partition=train` 或 `partition=holdout` 下载 UTF-8 JSONL。清单中记录两侧的行数、字节数和 SHA-256。

撤回提交当前 `version` 和 `reason`。新预检会忽略撤回条目，已有发行的历史清单仍可查。发行中的导出问句被撤回后，两侧文件均停止提供下载，已经领取的副本需由各使用方依馆务流程处理。编辑可从问句的发行记录查到它是被导出、由其他问句代表，还是仅参与过分组。

源码按文字处理、编审流转、发行、存储和 HTTP 契约组织。数据修订和发行保有各自的不可变记录。写入和重放回执一起提交，服务重启后仍可对照。

## 去标识交付（合作方）

去标识子系统与既有编审/发行共用同一 SQLite 与凭据体系，所有来件均为本地合成资料。角色新增 `partner`：合作方账号编号须等于合作方编号，只能读取本合作方的交付；`editor` 标注线索、起草披露稿；`reviewer` 独立复核披露稿；`publisher` 登记合作方、预检与发行批次、办理停止与事件。除下载外，去标识管理接口只对馆内角色开放，响应中的身份簇、线索原句和分组理由不会出现在合作方文件或合作方视图里。

### 资源与入口

| 操作 | 入口 | 角色 |
| --- | --- | --- |
| 登记/查询合作方 | `POST /v1/partners`，`GET /v1/partners`，`GET /v1/partners/{id}` | 编辑、发行可读；发行创建 |
| 暂停/恢复合作方 | `POST /v1/partners/{id}/status`（`status`: `active`/`suspended`） | 发行 |
| 查合作方累计暴露 | `GET /v1/partners/{id}/exposure?comboLimit=3` | 编辑、审阅、裁决、发行 |
| 列/办合作方交付 | `GET /v1/partners/{id}/deliveries`；`POST /v1/partners/{id}/deliveries`（等价于按路径绑定合作方的正式发行） | GET：发行、编辑、该合作方；POST：发行 |
| 标注/查询线索 | `POST /v1/questions/{id}/clues`，`GET /v1/questions/{id}/clues[?revision=]`；顶层别名 `POST /v1/clues`（体含 `itemId`）、`GET /v1/clues?item=` | 编辑 |
| 撤回线索标记 | `POST /v1/clues/{id}/retract`，`GET /v1/clues/{id}` | 编辑 |
| 起草/查询披露稿 | `POST /v1/disclosures`，`GET /v1/disclosures/{id}`，`GET /v1/questions/{id}/disclosures` | 编辑起草；馆内角色可读 |
| 独立复核披露稿 | `POST /v1/disclosures/{id}/confirmations`（别名 `/reviews`、`/review`） | 审阅人，且不得是起草人 |
| 复核对照原始依据 | `GET /v1/disclosures/{id}/basis` | 馆内角色 |
| 登记/查询同源链接 | `POST /v1/source-links`，`GET /v1/source-links[?item=]` | 编辑、发行 |
| 批次预检 | `POST /v1/deid-plans`（别名 `/v1/partner-plans`、`/v1/disclosure-plans`） | 发行（preview，免幂等键） |
| 正式交付批次 | `POST /v1/partner-deliveries`（别名 `/v1/batches`、`POST /v1/partners/{pid}/deliveries`） | 发行（写，需幂等键） |
| 交付详情 | `GET /v1/deliveries/{id}`（别名 `/v1/batches/{id}`、`GET /v1/partners/{pid}/deliveries/{did}`） | 发行/编辑/审阅/裁决为馆内全量视图；`partner` 仅本合作方脱敏视图；`reader` 为脱敏视图 |
| 下载分区 JSONL | `GET /v1/deliveries/{id}/rows?partition=train|holdout`（别名 `/v1/batches/{id}/rows`，另有 `/v1/partners/{pid}/deliveries/{did}/rows`） | 发行、本合作方、读者 |
| 停止领取 | `POST /v1/deliveries/{id}/holds`（`scope`: `delivery`/`rows`）；整批撤回别名 `POST /v1/deliveries/{id}/withdrawal` | 发行 |
| 馆务事件 | `POST /v1/incidents`，`GET /v1/incidents`，`GET /v1/incidents/{id}`，`POST /v1/incidents/{id}/resolve` | 发行办理；馆内角色可读 |

写接口同样要求 `Idempotency-Key`，重试沿用既有重放回执规则。请求体上限、JSON 校验、错误结构与既有接口一致。

### 线索标注与指向分类

线索挂在某条问句的某个修订原文上，字段为 `id`（可省略，服务生成 `clue-*`）、`revision`（默认最新修订）、`kind`、`referent`、`start`、`end`、`quote`、`cluster`、`weight`、`facets`、`note`。跨度按 UTF-16 下标与完整字素边界校验，`quote` 必须与原文切片一致。

- `kind`：`name`（姓名）、`contact`（联系方式）、`quasi`（只有与其他线索合用时才涉及身份的内容）。
- `referent`：`visitor`（来件访客本人）、`relayed_visitor`（转述的另一位访客）、`venue`、`exhibit`、`organization`（同名的场馆、展品或正式团体）。后三类是公共实体，默认不按访客身份信号累计；若馆员判定它在合用中指向某访客，可把它挂到该访客的 `cluster`。
- `cluster` 是馆内合成身份簇编号（小写字母开头的 slug），把跨来件、跨线索但指向同一合成访客的标记连起来；它只存在于馆内记录、预检和事件诊断中，绝不进入合作方文件或合作方视图。
- `weight` 为 1–5 的线索权重；缺省时 `name`/`contact` 为 3，`quasi` 为 1。`facets` 是该线索贡献的粗粒度身份面标签。

例如“林老师”（常见称谓，权重 1）、“周六唯一一团”（稀有时间+唯一团体，权重 1）、“实验三小”（学校简称，`referent=organization` 但挂同一 `cluster`，权重 1）分别落在三份来件上；任何单条都不越阈，同一合作方累计三条后权重和达到默认阈值 `comboLimit=3` 即判再识别。学校名（权重 2）与唯一到访时段（权重 2）同批并存时合计 4，同样拦截——知道问的是团体预约可以有用，具体学校名和唯一时段不能同时给出。

### 披露稿与逐项粒度

同一来件可以有多份披露稿，各自有独立 `id`、改写后的 `text` 和 `masks`。每条遮盖处理针对一个线索：

- `granularity=exact`：该线索字面原样保留，服务校验 `text` 仍含 `quote`；
- `granularity=general`：泛化为通称，须给 `replacement`（如“林老师”→“一位老师”），服务校验原 `quote` 已消失且替换文字出现在新稿中；
- `granularity=removed`：删除该线索，服务校验原 `quote` 不再出现。

未在 `masks` 中出现的线索视为该稿保留。披露稿文本同样经过问句文本规则（≤400 UTF-16 单元、无控制字符）。起草人是当前操作员；编号重复返回 `disclosure_exists`，遮盖引用不一致返回 `invalid_disclosure`。

### 独立复核与证据成立

披露稿创建后为 `pending`。审阅人（`reviewer` 角色，且 `actor.id` 不得等于 `draftActor`）提交 `POST /v1/disclosures/{id}/confirmations`：

- 确认：`{outcome:"confirmed", annotation, note, sameIntent?}`。`annotation` 是针对**新文本**、按该来件所用规范校验的纳入标注（意图须存在、必标证据类型齐全、跨度与新文本切片一致、同次不重叠）。这保证交付行里的证据引句永远能在交付文本中定位，不会引用已被抹掉的原片段。
- 驳回：`{outcome:"rejected", reason: "lost_intent"|"mask_failure"|"evidence_unverifiable"|"other", note}`。

服务把确认标注的意图与原始审校决定的意图比对，记录 `sameIntent` 与 `sourceIntent`；审阅人显式声明 `sameIntent:true` 但意图不一致会被拒绝。`GET .../basis` 返回原文、原始决定、全部线索、每条原始证据跨度在新稿中的投影（`intact`/`range`）和遮盖核对，供复核人“照新文本和原始依据”判断。

保留“团体”通称往往足以支撑改约意图（如“我只能跟团体进公共区，能改预约吗？”）；但若“定在周日”原先依赖“我们班有春游活动”这类活动线索才成立，去掉活动线索后旧证据跨度在新稿中投影失败，复核必须在新文本上重新给出可定位证据（或驳回），系统不存在把旧跨度直接搬到披露稿的承接路径。过度抹除（如只剩“能改吗？”）应由复核驳回；未确认或被驳回的稿不得进入覆盖计数。

### 按合作方累计的预检与发行

`POST /v1/deid-plans` 请求体：

```json
{
  "partner": "co-a",
  "assignments": [
    {"disclosureId": "d-lin-safe", "partition": "train"},
    {"disclosureId": "d-other", "partition": "holdout"}
  ],
  "seed": "batch-03", "holdoutPercent": 40, "minPerIntent": 1, "comboLimit": 3
}
```

`partition` 可省略，由分配器按确定性种子分配；`minPerIntent` 允许 0（不设每侧下限），`comboLimit` 为 2–8，默认 3。预检返回 `fingerprint`、`ready`、`blocks`、`warnings`、`assignments`（含最终分区与批内行号 `rowId`）、`coverage`、`counts`、`exposure.clusters`、`lineage`、`surfaceGroups` 和 `draftOptions`（该批每个入选来件的**全部**已复核稿在当前累计上下文中的 `usable` 与阻断原因）。

核定规则：

1. **累计暴露**：以该合作方**所有已发行批次的实际交付行字面**为准（含事后被逐行停止或整批撤回的副本——已领取事实不消失），扫描其中仍可读的线索字面，按 `cluster` 对去重线索权重求和；越阈簇给出 `cumulative_exposure` 块与归因（历史线索、本批各稿贡献的线索、原句）。预检上下文 = 该合作方全部历史 + 同批其他用稿；某候选稿只有在自身向越阈簇贡献线索时才记为该稿不可用。新件可能使原本可用的两种稿只剩一种可用，`draftOptions` 即用于取舍。
2. **同源不拆侧**：谱系由显式 `family`、`/v1/source-links` 登记、规整文本相同与近重信号（复用 `formGroups` 同一套规则）取并集；同一来源谱系的不同披露稿（哪怕字面完全不同）以及字面相同的不同来源稿被结为不可拆分桶，必须落在同一分区。显式指定冲突返回 `split_conflict`。
3. **历史资格**：合作方过去领过某来源（任何披露稿、任何批次）后，该来源谱系在新批次中强制 `train`；再把新外观稿指定到 `holdout` 返回 `history_lineage`，不能因新稿字面不同恢复独立核验资格。
4. **覆盖只认同义确认代表**：覆盖按意图统计每个分区的独立谱系桶数与行数；只有 `confirmed` 且标注意图成立的稿计入，被驳回/未复核稿产生 `disclosure_unconfirmed` 块；某意图两侧独立谱系数低于 `minPerIntent` 产生 `intent_coverage`。换稿可能使恰好保住的一侧覆盖消失。
5. **同面碰撞**：不同来源稿改成相同字面且意图一致时进 `surface_collision` 警告并并桶、覆盖按独立谱系计；相同字面但复核意图冲突时产生 `conflicting_surface` 块。
6. 合作方被暂停时产生 `partner_suspended` 块。

预检通过后，发行人员向 `POST /v1/partner-deliveries` 提交 `{id, fingerprint, partner, assignments, ...政策字段, incidentId?, reason?}`；服务用同一输入重新编译计划并核对指纹（防预检后累计信息变化），有块则 `409 delivery_blocked`，编号重复 `delivery_exists`。发行在一个事务内写入批次、脱敏行和**暴露账本**（每行实际可见的线索/簇/权重/字面），并生成两侧 JSONL 的字节数与 SHA-256 收据。

合作方下载的 JSONL 每行只有：

```json
{"rowId":"r1","text":"一所学校的团体问预约能改到下周吗？","intent":"reschedule","spans":[{"kind":"requested","start":7,"end":14,"quote":"预约能改到下周"}],"partition":"train"}
```

`rowId` 仅为批内顺序号；不含 `itemId`、`family`、`batch`、`group`、`channel`、`clue`、`cluster` 或任何跨批次稳定标记。馆内详情（publisher 等角色）额外返回 `manifest.assignments`（精确到披露稿与来源修订的审计映射）、`exposure`、`lineage`、`surfaceGroups`、`exports` 收据和 `holds`；合作方/读者视图只返回计数、可用行数与停止行数。

### 停止、事件与替补续办

- `POST /v1/deliveries/{id}/holds`：`{reason, scope:"rows", rowKeys:[...]}` 逐行停止（对应 JSONL 下载过滤这些行，其余行照常；原始发行清单的哈希收据与行文档不可变保留）；`scope:"delivery"` 或 `POST .../withdrawal` 整批停止，此后下载返回 `409 delivery_withheld`。合作方暂停也会拒绝下载（`409 partner_suspended`）。
- `POST /v1/incidents` 支持 `missed_redaction`（目标含 `deliveryId`/`rowKey`/`disclosureId`，自动停止对应行或整批，并扫描交付文本与当前线索给出 `leaked`）、`shared_source`（目标含 `{left,right}` 或 `items`，自动登记同源链接，并停止**所有合作方**交付中引用这些来件的行）、`cumulative_exposure`、`other`。事件创建时同步生成 `diagnosis`：
  - `shared_source`：根因为同源关系；
  - `insufficient_evidence`：该来源所有候选稿都没有经复核确认、能在新文本中成立原意的证据，不能为补数进入训练；
  - `recipient_history`：存在同义且确认的替补稿，但当前约束（该接收方持有旧稿形成的累计暴露/谱系）使原选用稿不可行；诊断列出 `substitutes` 与 `blockedDrafts`。
- 发行员可用诊断中的替补稿重新预检并发行新批次，发行命令带 `incidentId` 与 `reason`，新批次清单记录 `manifest.remediationOf`；`POST /v1/incidents/{id}/resolve` 以 `remediated` 或 `closed` 加说明结案。馆内始终保留当时实际给过的披露稿版本、分区、摘要、停止记录与理由。

数据仍为合成资料；真实访客资料不得录入。源码按 `src/deid/`（模型校验、暴露与分区引擎、编排服务、打包）、`src/storage/schema.ts` 与 `src/storage/corpus.ts`（新表与不可变记录）、`src/api/routes.ts`（路由契约）组织，数据库版本从 1 自动迁移到 2，重启后合作方、稿件、交付、账本与事件均可对照。

## 数据范围

仓库中的问句、账号角色、合作方和馆务记录均为本地合成资料，去标识流程只处理这些合成来件，不接入真实访客数据。相似信号适用于有限的受控中文语料，审校与复核人员负责最终的纳入、意图、证据和披露判断；服务只提供可核对的标记、累计核定、不可变记录与拦截，不替代有权限者的复核。
