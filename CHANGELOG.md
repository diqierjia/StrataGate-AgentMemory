# Changelog

## 0.4.45

- 用单一 `directory.md` 地图文件、SQLite 未整理事件仓库与「书架阅读器 + Dreaming 工作台」全面取代旧版 `topicProjector` 严格 JSON 投影流程（Issue #274，PR #281）：
  - **零 Token 平滑迁移与统一水位**：旧版已投影主题零 Token 自动导出为工作区独立 `directory.md`；统一 `isEventWatermarkSatisfied` 逐事件水位校验与幂等回填，避免老用户升级后旧事件重新涌入未整理仓库，同时保证 `buildMemoryDirectory` 等只读路径零 SQLite 写入；
  - **目录检索与安全收口**：全面打通 `md-ch:` 章节检索、展开与 `anchorOnly` 语义；目录写入冲突改用不含原文的结构化 `TopicDirectoryMdConflictError` 并按当前可见事件过滤返回，防止已遗忘/隐藏内容经报错或 trace 泄漏；统一 `redactCredentials` 恢复大小写无关的 `Bearer`/`Basic`/`Token` 凭据拦截并排除普通中文/英文文档词误报；
  - **性能与撤销保障**：新增 `stat` 版本缓存、`O(1)` 事件短前缀索引、瘦身目录 API 载荷与快照二次确认恢复弹窗；
  - **长期记忆书架阅读器与全站风格统一**：重构为「总览同源 `#607f4e` 淡苔藓轻精装双页目录 + 紧跟标题 `N 条` 胶囊徽章 + 苹果流体弹簧二级单栏正文 + 2 层清透档案托盘与深蓝宝石 3D 月相仪」，支持浅/深色自适应与悬停查看 24h 冷却 / 30 分钟空闲条件。

## 0.4.44

- 将自动封块与自然衰减的单块表面容量上限由 `min(4,096 tokens, 窗口 4%)` 调整为固定 `32,768 tokens`（32k），避免常规编程对话刚封块即破前缀缓存或因 L4 略超 4k 直接坠落至 L2，同时仍自动压缩超 32k 的重度工具输出巨块（PR #287）：
  - 移除 `src/runtime.ts` 中的 `SURFACE_MAX_WINDOW_FRACTION` 及 `SurfaceMaintenance.checkpointLimit` 变更追踪，保留手动选层的整段 `contextWindow` 容量校验；
  - 同步更新 `docs/user-operation-priority.md` 与 surface 单测回归用例。

## 0.4.43

- 优化工作区与「会话记忆」导航体验（PR #286，兼容 DSH 0.3 与 DSH 0.4）：
  - 打开 StrataGate 时默认定位到最近一次真正发过消息的工作区，且手动切换工作区后不会被后台轮询静默拉回；
  - 「会话记忆」保持单一「当前对话」下拉框，展开顺序与 DSH 左侧对应工作区保持一致（支持置顶、最近更新、分组/平铺手动排序，记忆库残留历史会话附于末尾）；
  - 进入「会话记忆」时默认选中当前工作区最近一次真正发过消息的会话（跳过空白新会话，无活跃会话时优雅回退到首个会话）。

## 0.4.42

- 精简 `package.json` 中的 `engines.dsh` 与 `peerDependencies` 版本范围声明（PR #285）：
  - `engines.dsh` 及 11 个 `@deepseek-ai/dsh-*` 声明精简为单段连续范围 `>=0.1.7-rc.1 <0.5.0-0`；
  - `@deepseek-ai/cordis` 与 `@deepseek-ai/schemastery` 精简回 `~4.0.4 || ~4.1.0 || ~4.2.0` 与 `~3.18.4 || ~3.19.0 || ~3.20.0`，并同步更新中英文 DSH 文档及兼容单测（保留 DSH `includePrerelease` 下对 `0.4.0-alpha.1` 的完整兼容）。

## 0.4.41

- 拆分模型调用、结构化工具共用定义与 Topic 目录投影解析，保留调用、重试及校验行为。
- 修复输入预算导致 Topic 目录全部裁空时仍接受未展示章节编号的问题，按实际提供给模型的目录校验结果。

## 0.4.40

- 全面适配 DeepSeek Harness `0.4.0-alpha.1`（同时保持 `>=0.1.7-rc.1` 与 `0.3.x` 全系向后兼容，PR #284）：
  - 扩展 `engines.dsh`、`@deepseek-ai/dsh-*`（`<0.5.0-0` 含预发布子范围）、`@deepseek-ai/cordis`（`4.2.2-alpha.3` 及 `4.2.x`）与 `@deepseek-ai/schemastery`（`3.20.2-alpha.3` 及 `3.20.x`）声明，更新运行时兼容自检与 Ubuntu / Windows CI 矩阵（纳入 `0.4.0-alpha.1` 与 Node `^24.22.3` 校验）。
  - Dreaming 迁移至 0.4 主事件 `agent/request-finish`（区分成功/失败、遵守 waterfall `next()` 重试契约）并保留 `agent/request-error` 兼容与幂等去重；Dreaming 工作区读取升级为多目录只读白名单 `workspaceRoots[]`（启动挂载时一次性缓存 `realpath`/`stat`，兼容 Windows 8.3 短路径别名并拦截越界与符号链接逃逸）。
  - 新增 0.4 原生 DSH 项目 UUID 记忆分区（`stratagate_dsh_project_bindings` / `stratagate_dsh_session_bindings`，按能力探测启用并监听 `workspaceRegistry` 动态到达与 `domain/changed` 增量更新，保持 `namespaceFor()` 热路径纯内存 O(1)）：支持多目录共享记忆与切换主目录、同目录多项目独立隔离、0.3 单目录旧库与隔离每日笔记无损继承、删除项目留档不串老账及已落库会话移动不劈半。
  - 前端总览与聊天短期记忆切换为后端权威映射与 0.4 项目视图，紧凑展示末段目录名、多目录数及已删项目/旧目录区分（完整路径保留于悬停提示），安装冒烟脚本兼容 0.4 `session/events` 并在 404 时回退 `session/page`。

## 0.4.39

- 修复宽屏及侧边栏整页下顶部栏和总览页字体因 `--sg-overview-unit` 上限过高异常放大，统一总览版心为 `1200px` 并平滑 `720px` 断点过渡（PR #283）。
- 在 `scripts/check-client.mjs` 增加流动字号静态守门，拦截未封顶或伸缩倍率超过 `1.5×` 的流动字号，并更新 `docs/ui-map.md`。

## 0.4.38

- 补齐 SQLite 复合索引、消除管理台/Dreaming/设置同步全量读取，并建立永久大库基准与 CI 扩展性防线（Issue #265 性能根治第三波，PR #282）：
  - 在 `SqliteStorage` 增量新增 8 个向后兼容复合索引（`events/agent_events/memory_topics/memory_topic_jobs` 的 `(namespace, position)`，`event_sources/agent_event_sources` 的 `(namespace, event_id, position)` 与 `(namespace, message_id)`），19 条核心查询计划全部消除 `SCAN` 与 `USE TEMP B-TREE`；将启动全表 `SCAN event_vectors` 改为由触发器维护的按命名空间脏表按需清理；`reviewDuplicateEvents` 与 `undoDuplicateReview` 改为仅捕获受影响集合，不再调用双全量 `exportSnapshot()`。
  - `syncConfiguredSettings` 及三项衰减/块大小设置保存改为直接 SQL 更新 `memory_spaces`；Dreaming 轮询、Agent 记忆列表、图谱预览、重复整理页（含嵌套扫描改为 `O(1)` 映射）、冷启动目录与 Web 管理台全路由全面切换至轻量导航模型与按需消息水合，常规管理台读取零 `storage.load()` / 零 `exportSnapshot()`。
  - 新增 `npm run benchmark:large-db`（`scripts/benchmark-large-db.mjs`）万级大库一键基准与永久性 CI 守卫单测（`scalability-guardrails.test.ts` / `scalability-static-guardrails.test.ts`），持续拦截查询计划退化、无上限 `...arr` 展开爆栈与热路径回退全量读取。

## 0.4.37

- 优化大库后台写入事务与主题同步热路径，消除高频任务认领与事件落库时的全量快照克隆、全量校验与重复主题指纹重算（Issue #265 性能根治第二波，PR #280）：
  - 缓存 `canonicalJson` 键排序并复用已算主题版本映射与唤醒时间，消除单次保存触发多遍重复主题指纹计算；非事件/主题写入按脏域跳过主题同步，并在 `resumePendingWork()` 块处理之间加入 `setImmediate` 让出事件循环。
  - 扩展 `SqliteStorage.commitRecords()` 新增 `derivation-job`（摘要/抽取任务认领、完成、跳过、失败）与 `extraction-complete`（新事件入库、Element/Graph 投影任务入队与块就绪）增量事务路径：先在 SQLite `IMMEDIATE` 事务内执行单行租约防并发校验与精准写盘，成功后再按 `O(Δ)` 增量更新内存与基线，增量维护 `background_work_schedule` 而不扫全表事件，遇人工直接编辑、重复合并裁决、事件替代或 Dreaming 占锁等复杂场景自动回退全量路径。

## 0.4.36

- 优化长周期大库场景下的词法检索、抽取去重预筛与前台只读性能（Issue #265 性能根治第一波，PR #279）：
  - 将 `EventSearchCache` 从 2 MB 固定上限缓存升级为增量维护的内存倒排索引（`postings` + `duplicatePostings`），统一服务 BM25 检索与抽取去重预筛，并消除 `rankEventPool` 只读检索原地改写 `event.temporal` 导致前台 `appendTurn` 快路径被误退化的副作用；`extractEligibleBlock` 最新 4 条时间线候选改为单遍 `O(E)` 扫描。
  - 消除前台与图谱多处读放大热点：`SqliteStorage` 新增 `hasNamespaceMemory()` 轻查，使 `buildMemoryDirectory` 不再逐个冷开其他工作区；`blockPage` 移除 `exportSnapshot()` 全量水合深拷贝改为直读元数据；图谱检索与后台投影认领共用 `buildGraphViewIndex()` 预建索引消除 `O(N×(E+L))` 乘法扫描；修复 `backgroundWorkTimes` 复用已建 `approved` 集合。
  - 全面替换 `restoreSnapshot` 及仓库内随历史规模增长的 `splice(...arr)` / `push(...arr)` / `Math.min(...arr)` / `Math.max(...arr)` 函数参数展开，避免十万级记录下出现 `RangeError` 爆栈。

## 0.4.35

- 修复历史记忆块序号存在空洞时 `sealOpenTail` 按块总数递增导致序号碰撞的问题，统一改由当前最大块序号 `+ 1` 生成下一序号，并将封块序号与轮次元数据计算移入 `commitMutation` 写入队列内避免并发写撞号（PR #278，感谢 @yanjingzhaisun）；补充稀疏序号重启恢复、外部记忆导入、Agent 记忆写入与并发封块回归测试。

## 0.4.34

- 根治多处“一错连坐全盘失败”的过严拦截机制：会话表面维护由会话级熔断改为块级 `(session, blockId)` 隔离，单个不可替换块不再拖停整段会话的自动压缩与衰减（底层落盘故障仍保持会话级熔断）；DSH 启动兼容改为能力优先，允许一致的新版 DSH（`>=0.4.0`）或兼容次版本 Cordis / Schemastery 告警放行并交由真实接口自检，同时继续拦截缺包与混装。
- 优化模型抽取、图谱投影与画像维护的容错根因：图谱投影输入不再把历史批次外 Event ID 塞入已有节点/边诱骗模型误抄，过滤批次外 ID 并逐条隔离坏节点/坏边；事件提取引入短句柄 `M1`/`M2` 并逐条隔离坏事件，不再因 1 条异常连坐丢弃同块其余正常事件；画像维护在代码层直接锁定保留受保护短字段，不再连带作废长字段的有效精简。
- 统一界面语义状态、局部错误作用域与 `Dreaming` 专属词表：后端输出单一 `surfaceState`，对话内记忆条准确显示 `已由 DSH 自动压缩` / `层级待打开对话确认` / `完整原文 L5 · 100%`；「更多」页保存设置与详情页读来源失败改为就地提示与重试，不再弹出顶部全局红条；全站将 Dreaming 专属统一命名为 `Dreaming`（与后台处理、DSH 自动压缩区分），并以安抚式中文提示替代「终态失败」并折叠技术报错。

## 0.4.33

- 修复 DSH 0.3 下在「会话记忆」中切换历史块层级（L0–L5）时误报“这段历史已被整理，或夹有需要保留的系统、工具或插件内容”的问题：按 DSH 原生表面契约识别可安全替换的非用户事件，拆分宿主已压缩 / 受保护内容 / 历史缺失三类明确提示，并在已被 DSH 自动压缩的历史块上直接展示“已压缩”与明确说明，避免误导（修复 #275）。
- 优化未打开历史会话的切换与跳转体验：在「会话记忆」里对尚未打开的旧会话点击「改用」时，通过 DSH `sessionController.resolveAgent` 按需载入会话并当场应用层级（同时修复冷启动按需载入触发并发写库的版本冲突）；在「当前对话」旁与待生效提示条内新增「前往对话 → / 打开这段对话 →」一键跳转入口。
- 新增基于真实 DSH 0.3 与真实库影子副本的冷启动层级切换 E2E 回归脚本（`npm run test:e2e-surface-real`），并在 Ubuntu 与 Windows 兼容 CI 中补充 DSH 0.3 v4 常规会话与已压缩会话的实测用例。

## 0.4.32

- 重构 Web 后端模块：将事件权重轨迹计算、HTTP 请求体解析与脱敏、派生任务状态、历史会话恢复、主题目录投影与路由处理（含每日笔记作用域隔离与 ETag 联动）拆分为独立模块，保持接口响应与前端展示不变。

## 0.4.31

- 优化长周期大数据量场景下的向量存储与检索性能：`event_vectors` 增量新增 4 字节小端 `Float32Array` `vector_blob` 列与 `(namespace, model)` 索引，新写入直接落二进制 BLOB，旧库只读零改动、可写加载时按批无损惰性迁移；按 `(namespace, model)` 维护有界 LRU `Float32Array` + 预计算 L2 范数缓存并通过 `PRAGMA data_version` 跨连接自动失效（Ref #265，感谢 @yanjingzhaisun）。
- 增强 Embedding 向量回填自适应能力与可观测性：新增可选配置 `embeddingBatchSize`（`1..256`），遇到 HTTP `400/413` 批上限拒绝时自动二分降批并按 `(url, model)` 记住可用上限、保留已成功分片；连续失败触发指数退避、记录 `embedding` 阶段诊断与节流告警，避免小批上限服务静默失败导致 0 向量覆盖（Ref #265）。
- 拆分 `memory_topic_state` 单行膨胀状态并优化写入热路径：增量拆出 `memory_topics`、`memory_topic_jobs`、`memory_topic_versions` 三张 `STRICT` 表按差量落盘、租约续期改单行更新，旧库首次写入自动无损迁移；终态 Dreaming 运行记录自动裁剪过程 map，检索更新 `lastRetrievedAt` 走轻路径提交并消除 `memoryTopicState` 重复深拷贝（Ref #265, #111）。

## 0.4.30

- 修复 `scripts/worktree-slots.mjs` 的 `release` 命令在 Windows 上未先拆除工作树 `node_modules` 等外部 NTFS junction 导致紧接着运行 `git worktree remove --force` 误清空主目录 `node_modules` 的问题，新增 `--remove` 一步安全拆联接并移除工作树选项，更新 `AGENTS.md` 与跨平台回归单测（并在 GitHub Actions Windows Runner 中运行校验）。

## 0.4.29

- 修复会话记忆页面切换历史块层级（L0–L5）改不了或弹回原样的问题：将历史块摘要层级可用性与长期事件提取状态解耦，打通 DSH 0.3 实时会话上下文回写，并优化页面切换时的状态同步与就地提示（修复 #272）。
- 解除多处跨模块强耦合与过度严苛的报错阻断：主题索引自动重试改由单条记录独立控制、工作区本地目录不存在时允许以纯记忆模式继续 Dreaming 整理、多工作区列表与跨工作区检索隔离单个异常库、损坏的旧版 v0 会话文件改为告警跳过不阻断启动、退避等待中的定时任务不再阻塞其余后台工作，以及请求链路与画像读取异常时局部降级不互相拖垮。

## 0.4.26

- 新增可选配置 `dailyNotesScope`（默认 `global` 跨工作区共享，可切 `namespace` 按工作区独立保存与注入）和 `defaultSearchScope`（默认 `all` 跨工作区检索，可切 `current` 仅检索当前工作区），支持配置文件与设置界面自由切换，工具描述、提示词与网页端同步生效（PR #266，感谢 @yanjingzhaisun）。

## 0.4.25

- 重构 Core 图谱节点检索：将匹配、排序和证据结果组装从存储模块拆分，保持检索接口与结果行为一致。

## 0.4.24

- 重构检索证据批次管理，防止同一批次并发重复写入，并在跨工作区部分写入失败后安全重试。

## 0.4.23

- 优化记忆目录和常驻画像的提示词注入：会话首次提供完整内容，后续追加变化；内容删除、会话恢复或历史压缩等无法安全增量更新时重新建立完整基线。
- 含记忆更新的旧会话缺少轮次标识且时间戳碰撞时，保留原有历史和当前消息，避免错误替换。

## 0.4.22

- 去除自动召回事件中重复的顶层发生时间字段，保留时间信息并区分提及时间与事件发生时间。

## 0.4.21

- 修复 Dreaming 宿主会话已清理时打开记录或继续整理的错误提示，避免创建空白历史会话。

## 0.4.20

- 适配 DSH 0.3.0-rc.3：纯净聊天模式跳过不可使用的记忆上下文计算，更新当前宿主与兼容测试矩阵。

## 0.4.19

- 改进长期事件检索：展示未满足的筛选条件、实际参与者和时间依据，按真实时间排序后再分页。

## 0.4.18

- 修复 DSH 0.3 中 Dreaming 系统提示词段落顺序与工具返回值导致的序列化错误，并统一净洗普通记忆工具返回值。
- 修复 Dreaming 原生只读工具路径围栏兼容新旧宿主的问题；收尾时保留工具列表，同时继续执行写入边界和证据闭环。

## 0.4.17

- 缓存长期事件的加权分词结果，重复检索时减少分词开销；事件内容变化或删除后更新缓存，并保持检索排序一致。

## 0.4.16

- 修复 DSH 0.3 中 Dreaming 在步骤准备后修改模型和推理强度导致的请求失败，兼容旧版宿主。

## 0.4.14

- 修复自动召回在上下文容量估算中重复计数的问题，保留原始消息及来源信息。

## 0.4.13

- 合并普通会话记忆工具，通过统一入口按操作检索、读取和写入记忆，保留授权、参数校验与证据批次闭环。
- 支持在评估证据时同时记录实际采纳的来源，并更新提示词与工具说明；聊天引用和 Feed 识别新工具，同时兼容历史工具记录。

## 0.4.12

- 适配 DSH 0.3 的工具注册表与提示词段顺序，扩展兼容声明和运行时依赖族检查，并将 0.3.0-rc.1 加入兼容测试矩阵。

## 0.4.11

- 自动召回排除来自当前会话的事件；首个候选超出容量时保留导航信息，并继续尝试后续候选，提高可用容量利用率。

## 0.4.10

- 将 Dreaming V2 工具收拢为 `dreaming_search`、`dreaming_read`、`dreaming_write`、`dreaming_finish`（按需附加 `dreaming_workspace`），修正 Topic 展开按小节数（上限 20）分页的说明与边界校验。
- 移除 Dreaming 启动前硬编码失败任务重试循环，改为在开场简报中分层展示终态失败任务、折叠待自动重试任务与本版本已标记为疑似程序问题（`defer`）的任务（升级新版本后自动重新浮出复查），由模型自主决定重试、忽略或暂留，并将失败任务统计与记忆变更统计分开记录；同步补强 Dreaming 期间 Topic 重试的会话租约并发校验。

## 0.4.9

- 将 DSH 兼容下限提高至 `>=0.1.7-rc.1 <0.3.0-0`，移除已断链的 0.1.2-rc.1 及 0.1.5/0.1.6 旧兼容矩阵与逻辑。

## 0.4.8

- GitHub Release 优先展示中文更新说明，自动合并上次发布以来的版本记录，并提供完整变更对比链接；无法生成时回退 GitHub 自动说明。

## 0.4.7

- 优化图谱失败任务的覆盖判定，避免大库中重复扫描已完成任务，并补充版本与时间边界回归测试。

## 0.4.6

- 将常驻画像、记忆目录和每日笔记移入系统提示词，避免自动记忆变化时重复注入；允许安全替换已封块内的宿主临时上下文。

## 0.4.5

- 修复第 1–6 轮刚封块为 L5 时因重写原始对话、前置块头及自动召回跳变导致 KV Cache 前缀失效的问题（#240）：L5 刚封块时保留 DSH 原始消息序列一字不动，仅在第 6 轮位于对话末尾时追加极短的 `notice` L5 封块尾签（注入 `Block`、`Turns` 与 `Level: L5`），第 7 轮提前到达时不插错位尾签；随时间衰减降到 L4 及以下时将原始消息与 L5 尾签作为连续区间整体原子替换为压缩块，并将全部块元信息统一后置至正文末尾；通过 `dshMessageSource('snapshot')` 分流解析实现新旧格式双向防伪造与全版本历史兼容；同时修复 `assembleAutoContext` 跨封块统一读取最近 2 轮原文以消除封块瞬间的 `system prompt` 自动召回抖动。

## 0.4.4

- 修复 `settleStaleFailedJobs()` 调用全量快照导出导致已封存历史块和消息正文被全部加载进内存的退化（#231），改用轻量元数据视图，保持按需加载与有界缓存不被破坏。

## 0.4.3

- 优化历史对话 Block 检查点排版以保护降级场景的 KV Cache 连续前缀（#237）：将不可变的 `Block: <id> | Turns: <起>-<止>` 保留在块头便于模型直接识别 Block ID，将降级时变化的可变字段 `Level: L<n>` 移至正文末尾单独一行，确保正文不变仅层级降级（如 L2→L1、L4→L3、L5→L4 回退）时正文及此前全部前缀逐字节一致；同步加强 `blockSurfaceMessage` 与 `checkpointLevel` 锚定解析以防止正文伪造内容干扰、向后兼容历史旧头部检查点，并在旧→新迁移时消除 JSON 换行转义导致的取整边界 `+1 token` 误阻断。

## 0.4.2

- 优化常驻画像（`memory_profile_update`）与长期事件记忆（`memory_remember`）的系统协议与工具契约（#236）：将 `Memory writing` 重构为信息优先的分层机制说明，明确常驻画像每次会话自动注入（列出 `responsePreferences`、`standingInstructions` 等全部 12 个字段及其语义、整字段替换与清空契约），而 `memory_remember` 仅在相关情境经检索召回（限定特定话题/项目偏好等）；同步为 `memory_search_experiences` 与 `memory_get_blocks` 补齐 `batchId` / Evidence Gate 机制说明，并更新对应文档与回归单测。

## 0.4.1

- 优化检索收口恢复流程并改为优雅降级防炸轮（#235）：在 `closing` 阶段直接把未结算批次快照（`batchId`、可用 `evidenceRefs` 与当前评估状态）与清晰收口路径提供给模型，同时保留检索工具；为未结算批次新增独立 `abandoned` 终态，放弃时不伪造回执、不修改已登记批次与采用统计且不阻塞下一轮；将 `agent/turn-stopping` 与 `system-prompt/assemble` 中全部 5 处主动 `throw` 改为 `degraded` 优雅收口并记录轻量无正文诊断，保留已有回复与宿主取消语义。

## 0.4.0

- 修复每日笔记、持久画像、记忆目录与自动记忆注入包含字面双花括号（如 `{{range .Mounts}}`、`{{foo}}`）时触发 DSH 模板变量解析报错导致每轮对话组装失败的问题（#232）：在支持 `context.interpolate: false` 的新版 DSH（`>= 0.2.2`）直接原生关闭注入上下文的模板插值，在旧版 DSH（`0.1.2-rc.1` ～ `0.2.1`）自动回退为无损单遍变量承载原文，保持数据库原文、其他插件上下文与诊断 token 估算不变。

## 0.3.99

- 为历史块和消息的按需加载增加有界缓存，冷数据逐出后可再次读取，降低长时间运行的内存占用。
- 加固并发保存、失败回滚与快照导出，保护历史内容及工具调用的完整性。

## 0.3.98

- 优化 Dreaming 自动整理调度与预算机制（#227）：改为按工作区最近活跃时间倒序调度，新增单工作区自动整理开关；创建/继续会话前校验目录存在以跳过失效工作区；为暂停状态增加结构化原因，使预算熔断后在次日本地零点重置或调高上限时自动恢复；每日预算按本地自然日零点重置，缓存命中按 0.1 倍折算。
- 优化 Dreaming 面板交互与宿主归档感知（#228）：已完成/已终止状态自动收起并精简「上次记录 / 撤销改动」入口，终态自动归档只读整理会话保持侧栏整洁；感知宿主 `workspaceRegistry.archivedSessionIds` 与 `turn/end: blocked`，对已归档暂停会话置灰继续按钮并就地提示原因。

## 0.3.97

- 按需加载已封存历史消息正文，保护搜索、展开和并发保存的数据完整性。

## 0.3.96

- 整理系统状态中的历史失败任务，支持查看和清除失效的失败提示。
- Dreaming 开始时处理失效任务并对可恢复的失败任务进行一次重试。
- 修复主题任务错误脱敏及图谱手动重试的历史状态。

## 0.3.95

- 修复重开后直接撤销外部记忆导入时，历史块列表和快照导出因残留的按需加载索引而报错的问题。

## 0.3.94

- 优化 SQLite 已封存历史块的加载：按需读取摘要与工具调用，并在保存前保护尚未读取的内容。
- 减少存储加载和重载时的重复深拷贝，补充按需读取和保存回归测试。

## 0.3.93

- 修复后台记忆模型调用将 `purpose` 标记为 `'compaction'` 导致与 `billion-context` 等上下文压缩插件冲突（#221）的问题：统一改为自有标识 `'stratagate-memory'`，同时兼容新旧版本 DSH 类型声明，不影响宿主真实上下文压缩与 Dreaming 停机保护。
- 保留流级错误元数据（状态码、错误码、`retryable`、`bili_final`、`cause`），遇到明确终局错误时立即停止单次与后台持久任务自动退避重试（保留手动 retry 恢复能力），并优化上游拦截伪造非工具文本响应（如 `<bili-snapshot>`）的错误提示；补充中英文 README 共存建议与单测覆盖。

## 0.3.92

- 修复多条记忆共享原始消息时，遗忘其中一条会错误隐藏其他存活记忆原话的问题；仅在没有存活引用时隐藏原话。

## 0.3.91

- 优化 Evidence Gate 模型侧约束（`packages/core/src/retrieval.ts`、`integrations/workbuddy/src/server.ts`）：在 `normalizeRetrievalAssessment` 中先对 `evidence_refs` 做首尾去空格（`.trim()`）归一化再执行空串、去重、当前批次归属与上限校验，避免模型输出首尾空白导致误拒；同时导出 `MAX_ASSESSMENT_EVIDENCE_REFS = 24`（从 8 条放宽至 24 条），同步更新 `RETRIEVAL_ASSESSMENT_SCHEMA` 与 WorkBuddy MCP `memory_assess` schema 上限，并补充 core 与 DSH 工具边界单测。

## 0.3.90

- 将外部 AI 记忆导入的语义去重、合并与目录归类统一交由 Dreaming V2 接管：合法 JSON 导入仅执行严格解析与完全相同指纹硬去重（库内与批内），不再逐条调用裁决模型阻塞，秒级进入预览并落库；损坏 JSON 仍保留模型兜底恢复与人工确认流程。
- 导入新增记忆落库后，若自动 Dreaming 开启且未超每日 Token 预算、当前无运行/暂停中整理任务，立即自动触发一轮 Dreaming（绕过 30 分钟空闲与 24 小时冷却限制）；若自动 Dreaming 关闭或暂未自动启动，则在导入完成页就地提供「用 Dreaming 整理去重」按钮。同时在 Dreaming 任务上下文增加 `externalImportSummary`，引导大批量导入时分页翻阅并合并相似项。
- 移除总览页顶部「X 组相似记忆，等你确认」横幅及「更多」页重复记忆待确认告警入口，并停用后台 Worker 的自动全库重复扫描（仅保留历史未完成手动撤销/合并检查点的安全恢复）。
- 外部导入的来源存储由整批共享单条超大 `RawMessage` 改为按候选拆分为独立来源消息（完整保留单条标题、摘要、详细上下文 `narrative`、原话引用与时间表达，同时共用同一个 `sourceBlockId` 保留整批撤销能力），避免大批量导入撑爆单条来源展开或 Dreaming 核对上下文；同步收紧导出提示词以减少例行盯盘类重复状态刷屏并移除未使用的顶层字段。

## 0.3.89

- 重整设置页信息结构，在「更多」页按记忆层补齐 **常驻画像 / 会话记忆 / 短期记忆 / 长期记忆** 四层对称分组（左栏为运行状态、显示、数据与反馈，右栏为四层记忆配置），取消混排的「引擎参数」分组并将各参数按所属层独立保存。
- 优化「会话记忆」开关排版，将开关直接置于「会话记忆」标题最右侧并在卡片顶部清晰说明压缩较早对话与关闭后的行为；将「常驻画像字数上限」「笔记时区」「启用知识图谱」归位至对应记忆层，并在「长期记忆」中新增「Dreaming 记忆整理」单入口跳转独立二级页面。
- 在「长期记忆」中新增实时持久化生效的 **AI 主动记忆（`agentMemoryEnabled`）** 开关，通过 `PATCH /api/stratagate/settings` 持久化至 SQLite、重启自动恢复，并动态注册/注销 `memory_remember` 工具与同步系统提示词。
- 对「高级设置」页去重并精简为 **模型与检索 / 诊断与数据** 两个聚焦标签，移除与「更多」页重复的记忆开关、参数与状态入口。

## 0.3.88

- 优化长期记忆书本目录右侧数量展示（A2 方案）：移除易被误读为页码的引导虚线（`.sg-toc-lead`）与顶部「事件」列头，将章节与小节事件数改为紧跟标题后的柔和「`N 条`」轻胶囊，右侧留白仅用于宽屏选中/悬停小节的「`→`」翻阅指向提示（窄屏内联展开时自动隐藏箭头并修正原右缘偏移）。
- 为长期记忆右页默认预览与展开小节概要新增轻量安全的纯 React Markdown 渲染（支持 `**加粗**`、`` `行内代码` ``、无序列表与轻小标题，零 `dangerouslySetInnerHTML`），消除正文裸露星号与代码标记。
- 修复宽屏双页模式下点击/切换小节时的闪烁问题：未展开小节不再短暂回落左列触发展开过渡，去掉切节淡入白闪，并将右页坐标同步改为 `useLayoutEffect` 在首帧绘制前完成对齐。

## 0.3.87

- 清理 `README.md` 顶部关于 GitHub 与 Gitee 同步仓库的说明句，使中英文 README 头部排版保持一致。

## 0.3.86

- 优化长期记忆重复扫描在大库量下的性能（`packages/core/src/event-duplicates.ts`）：在 `scanEventDuplicates` 中引入基于全局词频升序的精确前缀过滤（Prefix Filtering）、长度比剪枝与无临时数组交集计数，在数学上零漏报等价于原 Jaccard ≥ 0.8 规则的同时，避免长期数据积累后因高频项目词退化为近似平方级扫描，并补充 3,000 条高频共词压测及空文本/短文本/汉字二元词/随机语料对照暴力基准的严格等价单测。

## 0.3.85

- 优化 DeepSeek Harness 宿主设置弹窗内（约 480–540px 宽）的「StrataGate-AgentMemory」前端排版与留白：为 `FeedbackSettingsPage` 接入统一容器查询上下文并消除弹窗外层双重留白，采用精修双栏地层构图完整复用既有组件与字体体系（保留 721px 及以上宽屏样式与 440px 以下极窄单栏回退）。
- 调整窄弹窗下顶部工作区选择与 6 个页签的字号及间距，解决页签截断、标题挤压、统计数字过大与 14 天热力图过高溢出等问题，使首屏总览、Dreaming 入口与记忆地层完整清晰呈现。
- 补齐「常驻画像」「长期记忆」与「高级设置」子页的容器查询自适应规则（`@container sg-memory` / `@container sg-settings`），避免桌面宽屏弹窗中因误按视口宽度判断导致的多栏挤叠与文本截断异常。

## 0.3.84

- 新安装 StrataGate 后默认自动在 DeepSeek Harness 左侧栏显示「StrataGate 记忆」入口（`showSidebarEntry` 默认值由 `false` 改为 `true`），无需再进设置页手动点击添加。
- 保留「更多 → 显示 → 放到左侧栏」与「界面与显示 → 在左侧栏显示 StrataGate」开关：用户主动关闭后即时移出侧栏并自动退出当前侧栏面板，且配置持久化至 profile，重启与后续升级均保持隐藏不再强行放回；兼容 DSH `0.1.2-rc.1` / `0.1.7-rc.2` / `0.2.x` 宿主。
- 移除设置页标题下的「放到左侧栏」小提示条（`SidebarPlacementPrompt`），不再对主动关闭侧栏入口的用户反复提醒；同步更新单测、安装验证脚本与中英文文档。

## 0.3.83

- 新增实时生效的「会话记忆」开关（`sessionMemoryEnabled`，默认开启）：在「更多 → 会话记忆（压缩较早对话）」与「高级设置 → 会话记忆」中支持随时关闭或开启，关闭后停止会话记忆压缩与宿主上下文替换，对话上下文完全交由 DeepSeek Harness 宿主原生管理，并跳过 L0–L2 摘要模型调用（0 次 `summarizer` 消耗）。
- 关闭会话记忆期间，长期记忆仍按每 `blockTurnSize` 轮（默认 6 轮）正常提取 Event，知识图谱、主题目录、Dreaming、短期记忆（每日笔记）、常驻画像、原文检索及 Event 溯源（L4/L5）均不受影响；已有历史会话记忆块继续保留并支持只读预览 L0–L5；重新开启后仅对之后新封块的对话恢复压缩，不回头补压关闭期间的对话，也不会把更早的历史块人为推老。
- 界面同步联动收敛：关闭时「总览」会话记忆行显示「已关闭」标签并淡化柱条，「会话记忆」页展示关闭提示横幅、隐藏「正在记录」进度条并禁用「应用到对话」按钮，「更多」与「高级设置」自动置灰不生效的 `Block 衰减系数 λ` 与 `会话记忆状态` 并更新 `每块轮数` 说明。

## 0.3.82

- 修复跨工作区经验检索中「仅当前会话」（`session`）经验作用域隔离泄露问题：将核心层 `StrataGate.searchExperiences` 改为默认严格隔离（fail-closed，缺省或空白 `threadId` 一律拦截 `scope === 'session'`，仅维护检索如 Dreaming 显式传 `{ includeAllSessions: true }` 放行），并在 `StrataGateRuntime.searchExperiences` 中仅对当前工作区传入活跃 `threadId`、对其他工作区传 `undefined`，防止同工作区其他会话或跨工作区（含同名 `threadId` 场景）泄露单会话经验，并补全核心、Dreaming 与运行时回归测试。

## 0.3.81

- 加固核心事件权重计算边界防护（`packages/core/src/weights.ts`）：在 `memoryWeightAt` 中校验 `currentTurn`、`lastAdoptedTurn`、`mentionCount`、`floorWeight` 与 `forcedCap` 的有穷性并夹紧合法区间至 `[0, 1]`，保留所有正常有限输入及既有 `pinned` / `forcedCap` / `forgotten` / `archived` 语义，防止脏历史数据或 `0 * Infinity` 导致 `NaN` 穿透记忆召回排序，并补齐对应单元测试。

## 0.3.80

- 修复长期记忆「时间线」遗漏目录中可见 `agentEvents` 的问题：在启用 Agent 记忆权重时，时间线分页、筛选、搜索与 `dashboard` 时间线视图统一纳入可见 `agentEvents`，关闭权重时继续隐藏。
- 事件详情关联列表（`eventRelatedSummaries`）在启用 Agent 记忆权重时同步支持解析关联的未遗忘 `agentEvents`，并补充目录、时间线与 SQLite 持久化读取一致性回归测试。

## 0.3.79

- 加固 SQLite 并发超时与事务安全：为 `EventDuplicateMaintenance` 读写连接及运行时设置查询补齐 `timeout: 5000` / `PRAGMA busy_timeout = 5000`，将 `writeVectorSettings` 多键写入收口进 `BEGIN IMMEDIATE` / `COMMIT` 原子事务，并为 `metadata.ts` 与 `diagnostics.ts` 的 `ROLLBACK` 补充异常保护，降低长周期大数据量写入锁竞争风险。

## 0.3.78

- 每日笔记（短期记忆）升级为跨工作区共享的全局纯 Markdown 存储（`daily/global/YYYY-MM-DD.md`），首次读写或注入时自动无损合并迁移旧按工作区分存的历史笔记；前端「短期记忆」页同步接入全局接口并标注「跨工作区共享」。
- 保持上下文自动注入干净聚焦：常驻画像与每日笔记全局注入，会话记忆（Block）与长期记忆自动浮现/主题目录仅注入当前工作区，并在目录末尾附带极轻量的其他有记忆工作区清单。
- 关键词搜索工具（`memory_search_events`、`memory_search_graph`、`memory_search_experiences`、`memory_search_raw`）默认跨全工作区检索并按工作区分组返回（组头声明工作区、条目不重复字段以节省 token），支持按 `scope`/`workspace` 筛选；`memory_get_blocks` 与 `memory_list_topics` 支持按需切换其他工作区。
- 打通跨工作区 `memory_expand_*`、Evidence Gate 评估与采纳强化回写原工作区，以及经授权的 `memory_update_event` / `memory_forget`，并增加多工作区同 ID 歧义保护。

## 0.3.76

- 修复全新空库（0 工作区）下记忆面板停止后台轮询导致无法自动发现新工作区的 Bug，并监听宿主 `useWorkspaces` 变化主动防抖刷新，新工作区与新会话无需干等 30 秒。
- 顶部「当前工作区」下拉框支持合并展示尚未发起对话的宿主新工作区：切换后直接展示标准总览首页（工作区专属统计为 0，全局常驻画像正常显示字数），不提前写入空库记录，支持直接前往「更多」页导入其他 AI 记忆。
- 对齐前端 `workspaceProjectKey` 路径尾斜杠归一化与后端 `resolve(cwd)` 规则，并统一「更多」与「高级设置」页的当前工作区名称显示。

## 0.3.75

- 对齐 Auto-Dream 四阶段漏斗（定向 → 核实 → 整合 → 收口），取消每 48 条事件强制分批，改为单轮自主按需翻阅变动并一次收口；支持直接改写小节导读并跳过后台 Topic Projector 覆盖，以及事件改动快照一键回滚。
- 重构每日来信触发链路：移除独立定时写信，改为自动 Dreaming 完成后按配置时区触发同一工作区当日首次来信（附带该轮已保存改动，失败重试同一封）；手动「立即整理」仅在整理会话内汇报、不重复写信，并同步更新前端设置页说明文案与总览按钮布局。
- 新增自适应工作区只读核对能力：优先动态探测并放行宿主原生只读工具 `read` / `glob` / `grep`（附带工作区根目录与敏感路径护栏及进度记录）；当宿主未在全局注册原生工具时自动兜底挂载增强版 `dreaming_workspace`（支持递归找文件、跨目录全仓搜文字、分页读文件），彻底避免宿主工具表差异导致中断。
- 完善首屏上下文与跨日发现：`discoverDreaming` 记录变动对话块（`blockIds`）与未封块消息（`messageIds`）并支持首屏预览及 `dreaming_search(kind:"changes")` 按需翻页；移除重复的 `directorySkeleton` 仅保留 `directoryOverview`；首屏显式提供配置时区下的 `currentDate` 与 `timeZone` 供相对时间固化。

## 0.3.73

- 删除中文 README 中的仓库说明。

## 0.3.72

- 重构 Event 详情页，优化内容阅读、记忆状态和权重图表，并将 GitHub Star 展示更新为 123。

## 0.3.71

- 为 Dreaming 写入/更新 Event 增加未读原始消息正文提醒（不阻断写入）：当 `dreaming_event` 的 `create` 或 `update` 引入尚未通过 `dreaming_read(kind:"message")` 完整读完正文的原始消息来源时，照常保存并在结果中返回 `unreadSourceMessageIds` 与 `warning`，提醒 Agent 按需读取正文核对事实并在有出入时通过 `update` 修正；同时在 `dreaming_event` 工具说明中补充核对建议并补齐对应自动化测试。

## 0.3.70

- 优化并重构「长期记忆」页面前端为书本式双栏目录与右侧阅读栏版式：左侧呈现清晰章节/小节目录，右侧展开小节导读与关联事件卡并修复滚轮遮挡及桌面窗口动态最大高度，确保长导读与事件列表独立顺滑滚动。
- 修复章节作废后出现空标题「未命名主题」的根因：章节失效时同步清除 `dreamingManaged` 标记，并在保留既有标题/描述前校验非失效且非空；同时自动清理跨章幽灵成员引用并避免相同小节 ID 误合并不同标题小节。
- 增强 Dreaming 记忆目录整理与小节导读精炼：在 `currentMemoryTask.directoryOverview` 提供章节/小节健康指标（`unassignedCount`、`overviewCount`、`overviewChars`、`needsOverviewCondense`）与跨批未变化去重，新增 `merge-chapters` 合并同项目碎片章节、支持散落事件归节与基于既有概述直接 `set-overview` 提炼精简导读，并补充对应单测与真实记忆库 E2E 校验。

## 0.3.69

- 修复关闭自动 Dreaming 开关未停掉其他工作区在跑任务的问题：新增跨工作区/跨实例全局设置同步与外部 SQLite 状态轮询，任一工作区关闭 `autoEnabled`、`dailyLettersEnabled` 或下调 `dailyTokenBudget` 达到上限时，立即中止其他工作区正在运行中的自动 Dreaming 任务与在途模型请求，并在执行循环与 `llm/stream` 发起前兜底拦截。
- 区分自动触发与手动触发语义：明确手动启动或手动继续的 Dreaming 任务不会被关闭自动开关误杀。
- 补充跨工作区、多实例、外部写 SQLite、手动任务保护及 `dailyLettersEnabled` / `dailyTokenBudget` 联动的自动化测试。

## 0.3.68

- 美化并重构「短期记忆」页面布局与交互：采用同源砂金地层手账条与双栏阅读面板（`.sg-daily-split`），统一全站字体栈与字阶，新增月份分隔线、带入边界线、单条居中对齐、矢量右箭头与右侧粘性笔记阅读栏（支持行内加粗/代码渲染与自动换行）。
- 调整「短期记忆」列表事项展示：移除从正文误摘出的零散时间缀，使各行对齐统一；调整顶部「带入 N 天」步进器时即时同步左侧带入高亮范围、未带入切分线与右侧笔记状态标签。
- 补充单测与深色窄屏 E2E 浏览器校验。

## 0.3.67

- 修复升级触发历史全量重扫与主题目录条目大面积作废问题（Issue #190）：从主题事件指纹中剔除易变字段（`quotes`、`quotesOrigin`、`sourceMessageIds`、`extractorVersion`），对旧库历史指纹做就地兼容迁移，并消除跨主题依赖版本的传递扩散。
- 修复每日来信（`dailyLetter`）持续 `token-limit` 失败且空转扣费问题：发送请求前按上下文窗口自动裁剪过长消息并提高输出预算（4096），新增单日指数退避（15m → 60m → 跳过）与连续失败/从未成功 24 小时熔断机制。
- 修复主题整理（`topicProjector`）与摘要（`summarizer`）高失败率及无账单对账问题：向主题整理提供轻量全局章节目录索引并在冲突时置顶重试、规范化空值字段结构；摘要发请求前头尾压缩超长会话并提升输出额度；所有流式调用在适配器缺失 `usage` 时补记估算用量（`estimatedTotalTokens`）；停止将后台模型失败重复记为 `ingestion` 报错。
- 新增 Dreaming 永久开关、每日来信开关与每日 Token 上限控制（默认 500 万/天，0 为不限）：持久化配置并在「更多 → 高级设置」中直接展示开关、预算设置与今日真实消耗进度条；每次 Dreaming 调用前硬校验预算并在跨批次消息过长时自动收拢旧批次历史。

## 0.3.66

- 重构「会话记忆」页面布局与交互：左侧保留精简轮次地层条（轮次、标题、6 格层级条、估算 token，含左对齐尾部列与「正在记录」6 圆点进度及底部分尺/总 token），右侧详情栏支持 L0–L5 切换预览且不改变当前正在使用的层级标识，悬停/聚焦显示各层级说明提示。
- 优化字体渲染栈：移除易导致 Windows 上锯齿灰阶感的中文字体回退（如 `STSong`），将 `--sg-sans` / `--sg-serif` 对齐为更清晰的 `Noto Sans SC` / `Microsoft YaHei UI` / `Noto Serif SC` 字体栈并启用抗锯齿。

## 0.3.65

- 修复折叠态导致助手「记不住上一轮」的回溯断层（Issue #131）：优化封块 L0–L2 摘要提示词，要求明确保留用户直接要求、助手提出的具体方案/编号选项清单与待定项，让折叠块自身具备可回溯钩子。
- 增强对话块与事件原话检索路径：`memory_get_blocks` 新增可选 `order: "oldest" | "latest"` 排序并返回 `latestBlockId` / `latestBlockTurnRange`；`memory_expand_block.target` 补齐 `L0`–`L5` 与 `"next"` 层级说明；`memory_expand_event` 附带受控截断且过滤已遗忘来源的 `sourceMessages` 原话片段及指向 `memory_expand_block(..., target="L4"|"L5")` 的 `sourceHint`。

## 0.3.64

- 调整长期记忆 Event 默认衰减系数 `eventDecayLambda` 从 `0.15` 降至 `0.015`（保留原有 `currentTurn` 时钟与指数衰减公式，半衰期由约 4.6 轮延长至约 46.2 轮，解决普通历史事件权重过快贴底及与短期 Block 衰减倒挂的问题）；历史事件原始记录保持不变，升级打开旧库时非破坏性补充 `memory_spaces.event_decay_lambda` 并按当前系数实时重算权重与轨迹。
- 将 `Event 衰减系数` 暴露为空间配置项（范围 `0–0.2`，步进 `0.005`，`0` 表示关闭衰减），支持在「更多 → 引擎参数」与「更多 → 高级设置」中直接调整并保存，同时将原「衰减系数」明确标为「Block 衰减系数」并修复步进控件三位小数精度显示。

## 0.3.63

- 在 `scripts/worktree-slots.mjs` 中新增 `queue` 子命令与非阻塞版本排队/撞号提醒，支持 `--chore` / `--non-business`（`🔧`）非业务代码单标识；更新 `AGENTS.md` 明确“一个 PR 一个独立版本”规范并补充单测。

## 0.3.62

- 同步多工位并行开发与顺序合并工作流、独立递增版本号及前端真机验收截图规范（`AGENTS.md`、`scripts/worktree-slots.mjs`）。

## 0.3.61

- 修复 Dreaming 在多批次或同日增量整理时看不到当天已打水印主动记忆卡导致重复建卡的问题：在 `currentMemoryTask.todayAndChanged` 中补充当天新增/更新与本轮联动变动的事件、对话块、未封消息与笔记轻量路径索引（含 `source: "agent-recorded"`），引导模型按需 `dreaming_read` 后就地更新或替代。
- 同步包含前端界面模块拆分与长期记忆窄窗/跨章同名小节重叠修复（PR #181）。

## 0.3.60

- 主动保存长期记忆时可以指定短标题。省略标题时从正文提取首句，过长时在分句或词边界缩短并补省略号，详情保留完整记忆内容。

## 0.3.59

- 修复主动记忆与衍生 Event 的纠错编辑链路：允许 Dreaming 及经用户明确授权的对话回合通过 `memory_remember`、`memory_update_event`、`memory_forget` 修改、替代、合并或遗忘常驻主动记忆与衍生事件，并将已替代事件移出常驻上下文自动激活列表（仍保留检索可查）。
- 精简记忆协议与记忆工具说明，修正低重合度纠错未触发裁决及非冲突结果误写冲突标记的问题。
- 更新市场说明页演示动图与截图索引（PR #172）。

## 0.3.58

- 修复宽屏双栏长期记忆目录在点开章节后，右侧正文未溢出或滚到顶/底边界时滚轮事件无法传递到外层记忆面板的问题。

## 0.3.57

- 修复短期记忆列表中的「以下不带入」分割线默认落入左侧日期列的问题，使其对齐到右侧内容列。

## 0.3.56

- 可从记忆总览启动、暂停和继续 Dreaming，也可以打开对应的整理会话。长期记忆页保留双页目录。
- 助手在跨日后按工作区归档来信，每天最多一封。来信回顾当天会话里推进的事，可从总览打开和翻阅，独立于每日笔记。
- 来信末尾可展开查看当天整理涉及的事件和经验，以及合并后保留了哪些事件。

## 0.3.55

- 修复主题目录整理因概要挂到空小节而整批失败的问题。有效的事件归类会照常保存，升级后会自动重排这类已停止的任务。
- Dreaming 搬空小节后，目录会清理空节及其残留概要。同一次整理可以将仍有用的概要移到目标小节。

## 0.3.54 - 2026-11-18

- Dreaming 可根据跨会话的新记忆和变更自动整理 Event、目录、经验与每日笔记。整理在独立的 DSH 会话中运行，暂停后可以从保存的进度继续。
- 「高级设置」新增 Dreaming「立即整理」入口，可查看进度、暂停、继续或打开整理会话。
- 经验可以在普通会话中检索。Event 修正后的相关经验会进入复核，自动去重合并会将引用迁到保留的 Event。

## 0.3.53 - 2026-11-17

- 调整记忆总览的字体、记忆柱、统计数字与留白；根据侧栏和面板可用宽度统一缩放，修复应用缩放后标题换行、统计说明挤压及内容过大的问题。
- 统一常驻画像、会话记忆、短期记忆、长期记忆、更多及二级页面的顶部：标题、版本号、工作区、Star 和导航使用同一套字体、尺寸、颜色与间距。
- 工作区与运行状态指示跟随实际读取结果，读取中、失败或有待处理任务时不再继续显示正常状态。


## 0.3.52 - 2026-11-16

- 事件卡新增逐字引用：从来源消息里按相似度选一段原文作为引用，并在引用上标注「自动抽取、由算法选择、未独立验证是否充分支持摘要」。
- 引用来源写入事件元数据；升级后只回填缺少引用的旧卡，已有人工引用的卡保持不变，回填进度由旁表记录，重复启动不会重扫。
- 旧库只读兼容：该列不存在时历史数据照常读取，回填完成后再写入标记。

## 0.3.51 - 2026-11-16

- 修复工具返回结果中的图片在会话记忆 L5 表面丢失：附件引用扫描现在同时覆盖 `tool/result`。

## 0.3.50 - 2026-11-15

- 修复合并 agent 记忆时丢失来源：合并结果保留原候选的会话与来源关系；模型只返回标题/摘要时不再产生合成来源。

## 0.3.49 - 2026-11-15

- 修复自动召回使用上一轮的输入：Agent 循环在系统提示组装之前就领取当前输入，现在把本轮消息桥接进请求路径检索，让第一笔模型请求直接使用本轮问题。
- 连续输入会累积领取内容；召回前清空已领取输入，避免跨轮残留。

## 0.3.48 - 2026-11-14

- 高级设置界面打磨（纯前端）。

## 0.3.47 - 2026-11-13

- 检索设置改成从「更多」菜单进入（纯前端）。

## 0.3.46 - 2026-11-10

- 新增记忆总览：最近 7 天的记忆使用与采用情况、28 天热力格，按天聚合；每日笔记的条目数与最近写入时间直接从本地 Markdown 统计，不建证据批次。
- 面板第 6 轮视觉改版。
- Profile 总容量上限可在 2000–12000 字之间设置，维保触发线随上限移动（默认仍 6000）。
- 每日笔记的开关、时区与带入天数改为热更新，保存后无需重启。

## 0.3.45 - 2026-11-09

- 修复被预留的轮次丢失，并保留表面来源。

## 0.3.44 - 2026-11-07

- 图谱投影返回每条边的稳定 id，并把既有边交给模型，只有明确表达替换/更正时才 supersede；同一关系可以同时有多个当前目标，不再「目标不同就替换」。
- 停止 Block 表面的隐式替换，表面变更改走显式回归。

## 0.3.43 - 2026-11-07

- 修复进行中的预留被清掉、附件引用丢失。
- 附件与记忆的来源关系在保存、合并路径上保留。

## 0.3.42 - 2026-11-07

- 支持 DSH 0.2.2 运行时家族：该家族要求 Cordis 4.1.x / Schemastery 3.19.x 起，更早的现代宿主仍沿用原版本范围。

## 0.3.41 - 2026-11-06

- 修复永久失败的表面仍在请求路径上重试。
- 路由容量变化时唤醒被阻塞的表面。
- 保护原生上下文范围，并限制表面重试。

## 0.3.39 - 2026-11-04

- 本次发布没有代码改动：包内服务端源码与 0.3.38 逐文件相同。

## 0.3.38 - 2026-11-03

- 新增语义向量检索：事件向量写入、存量回填与语义召回车道（与词法结果一起做 RRF 融合），以及 rerank 精排；默认关闭，需要配置 embedding / rerank 端点与模型。
- 修复审阅反馈的缺陷：正文改写后旧向量仍被当成新鲜（改为按正文指纹校验）、语义车道未复用结构化筛选、查询向量缓存未带端点与模型身份、权重为 0 时仍在发请求。
- 向量路增加最小余弦阈值，语义召回可以诚实地返回「没有找到」。

## 0.3.40 - 2026-11-04

- 设置页新增向量检索与结果精排配置：支持 OpenAI 兼容 API 地址、密钥、模型列表读取、启停和检索参数保存。
- 向量模型配置与记忆处理模型分开，保存后只影响后续检索；清空地址并保存即可停用。
- 增加向量检索设置路由、配置持久化初始化和浏览器回归覆盖，避免新安装首次保存设置时缺少数据库表。

## 0.3.37 - 2026-11-02

- 后台记忆整理可以单独选择模型，与聊天主模型分开；设置页支持跟随聊天模型或指定服务商/模型，并在需要时才读取模型列表。
- 事件卡提取在发送前检查输入容量，容量不足或输出截断时拆分来源重试；提高事件提取输出预算，并限制整块累计调用、token 预算和耗时。
- 全部片段完成后才交给事件写入流程；来源错误或后续片段失败时保留原文和失败重试状态，避免把未完成的提取记成成功或跳过。

## 0.3.36 - 2026-11-01

- npm 包主页与问题反馈链接改为 Gitee，中英文 README 顶部补充入口说明；保留 GitHub repository 字段用于工具识别兼容。

## 0.3.34 - 2026-10-29

- 会话记忆列表按页补齐原文，关联数据批量查找；首页数据未变化时直接返回，减少大库重复读取。
- 追加对话、层级选择、置顶和采用记录改为局部事务保存，其他派生变化只更新相关记录，保留版本、租约和失败回滚保护。
- 修复原文删除的外键处理顺序，支持同一事务内重指来源、删除块及事件，以及撤销已持久化的外部记忆导入。
- 每日笔记带入新会话的日期数可配置为 1–30，默认仍为 3；已有笔记和会话固定快照保留。

## 0.3.33 - 2026-10-28

- 新增每日工作笔记：Agent 维护每个记忆空间每天一份 Markdown，支持精确替换、冲突原文、原子写入和上一版备份。
- 新会话带入最近三个有笔记日期的固定快照；日记读取不创建证据批次，Block 可读层与事件抽取输入仅保留工具操作摘要。
- 新增只读“短期记忆”页面，支持日期卡片、月历、Markdown 阅读、错误重试及日记开关与时区设置。
- 原 Block 页面改名为“会话记忆”，保留默认入口、内部标识和既有数据。

## 0.3.32 - 2026-10-28

- 用户手动选择的历史层级优先于自动单块预算；容量不足时先简略其他自动管理的历史，保留手动选择、当前输入、工具调用和原文。
- 区分内容预览与“让助手参考”，只展示已确认的实际层级；等待、失败和结果不明时就地说明并提供恢复操作。
- 修复保存失败后的历史层级恢复与重复替换问题，保护用户选择免受助手证据读取覆盖。
- 手动重试主题整理可优先执行一次，后续自动重试继续遵循原有限额与退避规则。

## 0.3.31 - 2026-10-28

- 修复手动展开 Block 后，已有低层检查点未同步为所选层级的问题；保留失败重试与原始记录。
- 修复证据结算工具拒绝 evidence_refs 为 null 的问题，空证据仍遵循证据校验规则。
- 将长会话的自动历史对账移出记忆组装路径，合并层级保存，减少重复写入。
- 已被宿主压缩的历史 Block 不再反复加入自动恢复队列或渲染；保留有效保存失败重试和用户选择。

## 0.3.17–0.3.30 - 2026-10-17 to 2026-10-27

- npm 已发布 `0.3.17` 至 `0.3.30`。这些版本对应源码快照 `c1b42bb` 后的连续发布；仓库中没有足够证据把每个 npm 版本精确对应到单独的功能提交，因此合并记录可验证的改动，不虚构逐版本清单。
- Event 去重与维护支持跨 Block 候选、AI 优先裁决、人工复核、完整合并稿、来源与历史保留、跨进程恢复和可撤销操作；schema 升级到 13。
- Dreaming 目录整理支持跨小节原子改写概要、原生 DSH 会话与宿主上下文管理、目录占用、暂停恢复和更严格的事务与来源校验。
- DSH 兼容范围扩展到完整 `0.2.x` 与连续 `>=0.1.5-rc.2 <0.3.0-0` 接口范围，仍拒绝未验证的 `0.3.x`；同时补充 WorkBuddy 适配和相关回归测试。
- 发布文档改为 Gitee 与 npm-only 工作流。GitHub PR、CI、Tag、Release、trusted publishing 和 Roadmap 同步按当前项目要求暂停。

## 0.3.16 - 2026-10-17

- 修复桌面端主界面 `dsh-app://app/` 与反馈链接 HTTP 来源不同而漏判的问题；从桌面启动桥接读取当前后端地址，并在当前设置面板打开草稿。
- 修复反馈草稿链接被宿主 Markdown 再次交给侧边浏览器的问题；在当前 DSH 设置面板打开对应草稿，支持跨工作区和关闭后重开。
- 恢复针对 StrataGate 插件的 AI 邮件反馈草稿与只读诊断工具；AI 草稿直接进入检查页，同页修改、复制完整报告和获取邮箱，发送由用户手动完成。
- 持续批量记录本地模型用量、重试与恢复、运行错误和检索指标，按空间、模块、模型与版本汇总，反馈时自动附带诊断快照；后台普通失败保持安静。
- 标注采集范围、缺失用量与估算边界，限制明细和汇总保留量；详细日志和记忆正文由用户选择加入。
- 修复默认报告错误原文泄漏、跨工作区反馈导航被重置及重复请求；将模型取消与失败分开统计，保留取消前已返回的用量。

## 0.3.15 - 2026-10-16

- Graph 投影使用独立的 32,768 token 输出上限，并根据模型公布的上下文容量保留输入和余量，不再受通用 2048 token 默认预算限制。
- 所有 Graph 投影入口统一每批最多 8 条 Event；旧的可运行大批任务在领取时持久拆分，保留来源、已完成进度和重试限制。
- Graph 明确以 max-tokens 结束时，即使参数符合 Schema 也拒绝应用和完成任务；保留失败退避及重试上限，不追加同参数模型调用。

## 0.3.14 - 2026-10-16

- Persistent Profile 仅有称呼、语言、位置等受保护短字段时，不再调用模型整理；这些字段的单字段容量也不再触发整理。
- 成功整理后，可整理内容未变化便不再按 24 小时周期重复调用；仅修改受保护字段不会重新触发。可整理内容变化后仍沿用原有时间与容量条件，保留失败退避和并发写入保护。

## 0.3.13 - 2026-10-15

- 移除 Dreaming 的“消耗边界”、累计 token 上限设置和目录页估算消耗展示；旧任务继续时自动清除历史上限并保留进度与会话，内部计量和异常暂停保护保留。

## 0.3.12 - 2026-10-15

- 新增目录 Dreaming Agent：从目录页启动，通过专属会话查看运行详情，支持进度、暂停、继续与终止；保留原始 Event 事实。
- 提供独立的只读检索和来源分页工具，目录修改经来源、版本和归属校验后原子提交；持久化断点支持恢复。
- 注入用户画像与当前批次，压缩工作上下文；一次 Dreaming 使用独立会话，批次连续推进到整轮完成。
- 修复空回复导致过早停止、正常推理和目录分页被误判为空转，以及错误重试和无效输出可能持续消耗的问题；保留用户设置的消耗边界。
- 用临时窗口完整展示默认注入给 AI 的目录内容，简化目录页说明。

## 0.3.12-candidate.5 - 2026-10-15（候选编号 0.3.12.5，未正式发布）

- 空响应或普通说明不再立即结束 Dreaming：在同一 Agent Loop 内自动继续，连续三次没有工具行动才暂停；复用持久化计数，工具检查点和完成批次后重置。
- 8192 Token 的无工具叙述边界只统计普通文本，避免正常 reasoning 尚未调用工具就被误停；单次 32768 Token 总边界与真实错误暂停保留。
- 切批提示明确区分已完成的上一批与待处理的当前批，整轮完成后才结束。
- 修复目录列表正常翻页也被当作无进展的问题；新目录项计入进展并持久保存，换关键词重复查看已读项不重置空转计数。

## 0.3.12-candidate.4 - 2026-10-15（候选编号 0.3.12.4，未正式发布）

- 根据真实运行 trace 增加无工具调用回复的 8192 Token 边界；模型长篇重复叙述但未发出 Dreaming 工具调用时中断当前请求，保存断点并暂停，不影响已发出原生工具调用的步骤。

## 0.3.12-candidate.3 - 2026-10-15（候选编号 0.3.12.3，未正式发布）

- Dreaming 专属 system prompt 注入 Persistent Profile；仅在相关时参考画像偏好和持久要求，画像不作为目录证据，也不改变工具权限、范围或完成条件。
- 目录进度显示批次计数（例如 `1/14 批次 · 7%`），避免被误解为章节进度；章节可能拆成多个批次。

## 0.3.12-candidate.2 - 2026-10-15（候选编号 0.3.12.2，未正式发布）

- 修复 Dreaming 普通说明超过 2048 Token 或包含类似 XML 的工具文本时被提前取消的问题；真实原生工具调用可继续执行。单次响应仍有 32768 Token 上限，超限不自动重试。
- 完成后的总结请求沿用单次响应上限，不再额外限制为 2048 Token。

## 0.3.12-candidate.1 - 2026-10-14（候选编号 0.3.12.1，未正式发布）

- 修复 Dreaming 目录新页未计入进展、历史压缩后反复重读的问题：持久保存页覆盖，并在每次请求重建当前批次、必要概览、已读范围和失败写入断点；新页计入进展，重复页不计。
- 补全目录写入参数结构，拒绝嵌套 operations 和缺失 kind，并向 Agent 返回可修正的字段错误。
- 文字回复未完成批次时暂停，停止自动催促及失败请求自动重试；流式回复超过约 2048 Token 的普通说明或出现文本伪工具调用时取消当前请求，不限制整轮时长。
- 暂停原因与已完成批次/已保存修改显示在专属会话。新一轮创建新会话，继续沿用本轮会话与精简工作上下文，完整轨迹保留供查看。

## 历史候选 0.3.14 - Unreleased

- 修复 Dreaming 在真实 Cordis 插件上下文访问 sessions 未声明注入而立即暂停：通过可选服务查询完成目录路径解析与 flush，保持旧宿主可加载。
- 新增真实 ctx.plugin() 挂载回归，覆盖启动、暂停、打开宿主历史、继续与卸载；不再仅通过根 Context 验证。

## 历史候选 0.3.13 - 2026-10-14 (安装候选)

- 修复 Dreaming 专属会话缺少工作区 cwd，导致 DeepSeek Harness 历史接口返回 session/not-found；从对应活动或持久化普通会话恢复真实路径。
- 打开前 flush 会话；旧无路径会话给出重新开始的提示，保留已写入目录与旧日志。新增真实宿主历史接口回归。

## 历史候选 0.3.12 - 2026-10-14 (安装候选)

- 新增目录页 Dreaming Agent：使用独立的 DeepSeek Harness 会话按批整理章节、小节、Event 归属与带来源的总览/经验；提供进度、暂停、断点继续和终止。
- Dreaming 独立检索与只读取证复用 Core，避免创建用户聊天证据批次或修改 Block 展开、衰减及记忆权重；通过持久化认领和来源版本校验拒绝并发覆盖及迟到写入。
- 目录页增加“AI 会看到的目录”浮窗，完整展示实际默认注入文本；移除占用主页面空间的说明。Dreaming 运行详情直接打开真实 DSH 会话。
- Dreaming 增加连续无进展和每批 64 次成功提交后的暂停边界，支持人工继续；完整计量实际模型请求，拦截请求不计消耗。
- 大 Event 分页使用稳定序列化与内容版本断点，重启后可靠恢复；完整来源读取后才允许完成批次。

## 0.3.11 - 2026-10-14

- 修复长期记忆的知识图谱与事件时间线工具栏在窄设置面板中挤压搜索框的问题；统计移至下方，按钮按可用空间换行。
- 简化节点与关系统计，关系总数与当前搜索、类型/标签筛选和归档过滤采用相同节点集合，保留部分显示与全部显示的区别。
- 反馈与联系的第二、第三步统一在步骤条下方提供“← 上一步”；返回保留输入、附加信息勾选及已检查的报告快照。

## 0.3.10 - 2026-10-13

- 修复首次登录尚无工作区记忆时出现“知识图谱更新未完成 · 0/0 Events”的误报警。
- 图谱展示统一统计有效的普通 Events 与 Agent Events，过滤无有效来源的历史任务；不修改历史记录或调度行为。
- 隐藏零分母和越界的图谱进度比例，保留真实处理与失败提示；补充真实 MemoryPage 浏览器回归。

## 0.3.9 - 2026-10-11

- 暂时封存 GitHub 反馈工具、提示和 UI 入口，保留相关实现供恢复；反馈联系邮箱改为 jiahongcheng61@gmail.com。
- 反馈页改为“描述问题 → 检查报告 → 邮件发送”，前后切换保留输入，复制和下载使用已经检查的报告快照，明确提示尚未发送。
- 联系作者提供可复制邮箱和邮件唤起失败时的手动操作提示；修复历史草稿中的非法 Unicode 编码、标题截断和草稿保存异常处理。
- 保留 0.3.8 已发布的后台调度索引、FTS 增量维护、任务续租和有界恢复修复，以及 0.3.7 的长概要修复。

## 0.3.8 - 2026-10-11

- 修复 #128 后台 Worker 空闲时持续加载所有 namespace 历史记忆的问题：通过可重建的 SQLite 任务调度索引发现到期工作，同进程新任务主动唤醒，跨进程和重启后继续可靠发现；保留 Summary、Extraction、Graph、Topic、历史整理额度及独立 Profile Maintenance。
- FTS 初始化改为按需检查和增量修复；未修改的历史消息不重复标记 dirty。调度索引重建对损坏 namespace 持久退避，避免阻塞健康任务；只有待封存原始消息的 namespace 也能恢复处理。
- 长模型任务持续续租；处理缓存中的过期租约前读取同 revision 的真实租约状态，防止跨进程误恢复。冲突重试保持退避，尝试次数耗尽后停止自动调度。
- 调度索引记录派生规则版本；Topic/Graph 的版本化恢复规则变更时，仅重新排队命名空间键并分批重建，避免旧空闲索引漏掉应恢复的任务，正常打开不反复重建。

## 0.3.7 - 2026-10-09

- 修复 #119：Topic 概要正文使用统一的 1000 Unicode 字符硬上限，提示词建议通常 300～600 字符；完整事件归类优先，按需生成概要，不复述存储层继承的有效旧概要。
- 删除未成功保存的违规概要草稿的强制补写规则，兼容并清理旧修复要求；合法空概要可以完成，但遗漏 Event、伪造来源或破坏已有记忆仍被拒绝。
- 复用版本化恢复机制，为受影响且仍有效的旧失败任务提供一次有界重试周期；不重置无关任务、不重复处理已完成 Event，重启不无限恢复。
- Topic 独立输出预算不受普通 defaultMaxTokens 限制，仅按已知路由上下文容量收缩；配置异常归类为 Provider 失败。原 finishReason=error 的根因仍需实际运行日志确认。
- 同步中英文 DSH 文档，补充长度边界、低默认预算、多 Event、持久化保护、恢复与诊断回归测试；真实模型合法率未测量。

## 0.3.6 - Unreleased

- #119 再次复审：修复约束与持久化共用按内容、类型、标题及来源集合去重的规则；复制合法段落或调整字段/来源顺序不能凑够替代数量，并在最终节过滤、去重后的待保存结果上再次校验，失败不提交任何进度。

- #119 复审修复：一旦观察到不合格 overview，记录合法来源、类型及必要替代条目数，在结构化重试、任务重试、重启和拆批中继续校验；删除错误段落、换掉来源或清空数组不能冒充修正。旧字段失败没有段落信息时要求至少一个合法替代，首次正常空 overview 仍合法，不保存模型原文。
- 已解决的 Topic 失败保留原失败历史并标记 superseded，退出 Dashboard 当前故障、目录失败详情及重试入口；普通投影、增量和 Section Backfill 共用当前未完成工作判断，部分已成功批次的人工重试只处理剩余 Event。

- 修复 #119 的 Topic 字段校验反馈：区分概要正文为空、纯空白和超长，返回安全字段位置、实际字符数及限制；Schema 与语义校验失败均向模型反馈具体错误，完整结果通过校验才提交，不裁剪或伪造内容。
- 首次升级打开 writer 时，用独立持久化 Recovery Version 为当前有效、仍有未完成工作的 Topic 终态失败任务自动开启一次新的最多三次尝试；已成功或来源过期的工作不重跑，重启及重复初始化不重复恢复，仍遵守历史额度、租约和版本保护。
- 历史整理状态按实际进度展示：失败时明确显示“部分完成”及剩余数量，恢复排队和运行时显示整理中，所有当前工作成功后才显示完成；保留诊断和人工重新整理入口，旧数据库及无 diagnostics 的任务兼容。
- 修复 [#125](https://github.com/diqierjia/StrataGate-AgentMemory/issues/125)：`memory_search_events` 搜索无来源块编号的主动 Event 时返回 `undefined`，被 DSH 无损 JSON 输出校验拒绝的问题；缺失的可选字段不生成属性，保留有效 Event、排序和证据引用。完整检索返回通过 DSH JSON 规则后才登记证据批次，失败不留下未解决批次或覆盖已有批次。

## 0.3.5 - Unreleased

- UI 明确标注裁剪后的默认目录仅含部分内容，在摘要末尾提供“查看完整目录”，可定位并展开全部章节的小节导航，不自动读取事件或展开总览。
- 默认记忆目录加入 Chapter 下的 Section 标题，继续保留章标题和 description，不注入 `.0` / overview 正文。目录始终限制在 400 个估算 token 内；超限时保留分类、分页和展开入口，先展示章信息，再逐轮补充各章的小节标题。
- 默认目录单独读取时复用活跃 Memory 或使用只读存储，不启动迁移、派生任务、模型调用或记忆强化。正常 prompt 组装先计算 Auto Context，再生成目录，最终注入仍为目录在前，冷启动不再重复完整读取 Memory。
- 自动上下文在读取 Block 和检索 Event / Graph 前检查外部 namespace revision，版本变化时刷新缓存；独立 writer 新增或遗忘的 Event 能在同轮自动上下文和目录中一致生效，无更新时继续复用快照。

## 0.3.4 - Unreleased

- 为 Topic Projection 提供独立的 32,768 token 输出请求上限；根据宿主公布的 context window 保留输入和余量，每次 payload 声明的预算与实际请求一致，包括结构修复和 reasoning fallback。
- 区分输出截断、JSON/schema、语义校验、超时、provider/worker 和来源失效等失败，保留安全原因码及运行元数据；不保存模型原文、reasoning 或 Event/Topic 正文。
- 仅在明确 `finish=max-tokens` 时有限拆批，不裁剪事件证据；失败任务仍遵守退避、历史额度和来源版本检查。目录和通用任务入口都可手动开启新的任务周期，重启后可靠保留，旧任务结果不再生效；升级不会自动复活历史终态失败任务。

## 0.3.3 - Unreleased

- 将小节成员关系与总览证据分开保存；总览可以为空，所有新整理事件仍有真实小节归属。保留非本批事件的多重归属，重分类移空小节时清理其旧总览，Agent 可读取有界小节索引并按需分页。
- 升级后首次 writer 打开时，定向补归类已整理但没有小节归属的旧事件，包括此前候选包保存的数据；保留原章节、已知归属和有效总览，不改事件事实。任务及迁移标记持久化，重启不重复排队，沿用全库每 10 分钟最多 2 个历史任务的额度、有限重试和人工重新整理入口，新增事件仍优先。
- 补归类按“章节、事件、来源版本”隔离任务及失败：某章等待重试或重试耗尽不阻止其他章补齐同一事件。进度保留未完成及失败的小节关系数；仅剩终态失败关系时显示失败与重新整理入口，不误报全部完成或持续处理中。

## 0.3.2 - Unreleased

- 优化 Event Extractor：更敏感地保留有独立用途的用户信息，保守判断 session/project/user 范围，减少 Agent 操作流水账，并保留已验证的根因、限制和结果。
- 收敛原子事件标题，约束历史关系锚点；同次提取的精确重复事实合并来源并保留首份目录提示，不重写或重新提取旧 Event。
- 增加可选 catalogHints 和 extractorVersion，使用兼容 schema-12 的 metadata 旁表持久化。目录提示仅用于导航，Element/Graph 事实投影输入均物理排除这些 metadata。
- 将模型输出的 scope 设为必填枚举；遗漏或非法值触发有限结构化重试，避免临时要求静默扩大为项目长期记忆。

## 0.3.1 - Unreleased

- 修复 #113：明确 Graph canonical name 的来源是 Event ID 字符串数组，aliases/tags 才使用 `{ value, sourceEventIds }[]`。严格 schema 校验前，仅将 value 与实际 node.name 完全一致、字段与来源类型合法的对象数组归一为 name 来源；不匹配或异常结构仍拒绝，重试提示指出具体字段，原有 supplied Event 边界不变。
- 升级后首次配置 Graph projector 的 writer 打开命名空间时，仅为匹配旧 name schema 错误完整签名、来源均可暴露的终态失败 Graph jobs 排队一次有限重试周期；复用原 job 和后台 worker，持久化恢复标记，重启不反复清零。已完成、无关失败、遗忘/归档来源的 jobs 不自动恢复；无需手改 SQLite，原有人工 retry 入口保留。

## 0.3.0 - 2026-10-06

- 将同名总览归为同一节：`.0` 保留各段独立来源的总览，`.1~N` 按来源去重并集分页；节身份不随新段落变化，浏览不写库、不增加模型调用。
- 小节按来源在章节成员中的最早位置排序，同位置由稳定节身份决定；模型把新总览放在前面时，已有小节编号仍保留，新事件形成的节追加。
- 将主题明确为长期大章节，章内支持具名小节；候选匹配结合有界成员线索，同名候选复用，避免按单个子功能或事件不断建章。
- 升级第 3 代主题整理器：节按长期类别归纳，同类缺陷、版本与处理状态进入同一节；第 2 代目录按历史额度重新整理，保留有效章的 ID、名称、成员顺序与创建时间，事件事实及全库预算不变。第 1 代碎章及无效旧派生语言仍退休。
- 增加失败历史批次的定向“重新整理”入口，校验来源及目录版本，排队为新的有限重试周期；重启继续、重复点击不重复排队，仍遵守每 10 分钟最多 2 批的历史额度。

- 升级长期记忆机制：默认提供精简的主题目录，支持按需展开主题概览，并通过 `memory_list_topics`、`memory_expand_topic` 和 `memory_search_events(topic_id)` 导航到真实事件。
- 主题与概览是可重建的导航层，事实依据仍来自 Event 与原始消息；浏览目录不产生证据批次，也不强化记忆，实际使用仍经过原有证据评估与采用流程。
- 兼容旧 schema-12 数据库。首次 writer 打开时冻结已有事件作为历史初始化集合，新命名空间立即完成空初始化；此后新增事件独立按增量整理，只读打开不迁移或写库。
- 历史整理按批进行，全库共享每 10 分钟最多 2 个历史任务的持久预算；新增事件优先，重启后继续未完成历史任务，已完成批次不重复处理。
- 校验所有生成来源的版本，来源修改、遗忘或归档后立即隐藏过期派生内容并拒绝迟到结果；稳定复用主题 ID，限制失败重试，避免失效主题或失败任务形成重复模型调用。

## 0.2.97 - 2026-10-05

- 修复 #107：显式检索批次须在最终回答前完成证据评估与 `memory_record_use`；遗漏时先完成收尾，再生成完整用户答案，避免内部批次状态成为最后一条回答。
- 补答通过真实 DSH 消息事件确认非空用户可见文本，拒绝空内容、仅推理和可识别的截断结果；最多三次尝试后明确失败，补答期间禁用工具，下一轮恢复。
- 修复 #108：Profile 支持默认地点、原有常驻城市及当前所在城市。临时旅行或出差城市跨会话保存到用户修改或清空，不自动覆盖稳定地点；未指定地点时优先当前城市，再参考默认地点。
- 地址设置显示“常用地址”“常驻地址（未说明时默认地址）”“当前所在城市（临时）”，移除原地点说明；旧画像数据保持可读，原有常驻城市有值时仍可查看和编辑。
- 保留 Evidence Gate、仅采用证据才强化的规则及 Profile 原有授权机制；不包含 Topic/目录检索方案。

## 0.2.96 - Unreleased

- 修复 #102：模型输出或历史数据中的异常 EventTemporal 字段不再导致记忆检索及后续长期记忆提取失败。
- 在事件解析、写入、SQLite 读取、快照恢复及检索边界统一校验字段形状，丢弃无法安全解释的字段，保留事件与来源；合法字段值和顺序保持不变。
- 本次为 0.2.x bug 修复候选，不包含已撤回的主题聚合、主题目录和主题检索机制。

## 0.2.95 - Unreleased

- Clarify the DSH `memory_search_events` tool description: search historical facts, decisions, plans, changes, preferences, outcomes, and timing with focused, distinctive queries; treat compact results as candidates and expand Events when needed to verify details.
- State explicitly that `rankScore` indicates retrieval order, not confidence or factual accuracy. Preserve the parameter structure, other tool descriptions, memory protocol, retrieval behavior, and WorkBuddy.
- Verify the approved tool and query descriptions and complete parameter JSON Schema through the final DSH tool registry.

## 0.2.94 - Unreleased

- Simplify the DSH main-agent memory protocol by removing tool-level batch, citation, and memory-merge details while retaining the six Block layers, evidence-gated use, adopted-evidence reinforcement, and Profile consent boundaries.
- Clarify when to search history outside the visible conversation, Event/Graph responsibilities, automatic memory versus explicit retrieval, evidence sufficiency, and targeted follow-up retrieval without repeating failed searches.
- Verify the complete approved protocol in assembled system prompts, including session-scoped and activated-memory contexts. Tool descriptions, runtime behavior, and WorkBuddy remain unchanged.

## 0.2.93 - Unreleased

- Support the complete DeepSeek Harness `0.2.0` version family: all Alpha, Beta, RC, and stable releases (`>=0.2.0-0 <0.2.1-0`), without listing individual prereleases as installation requirements. Preserve the previously supported DSH versions.
- Keep the startup guard aligned with the installation range, retaining checks for mixed DSH runtimes and incompatible Cordis/Schemastery patch lines. Use producer-owned message sources throughout DSH `0.2.0` so native V4 Session checkpoints and steering messages remain valid.
- Require the three host-owned Session Format peers to match the DSH `0.2.0` core version, rejecting mixed or missing codecs before migration; retain earlier hosts' compatibility rules. Fix the installation verifier's failure-probe host flag and directly pin its app-boot development dependency.
- Pin development dependencies to DSH `0.2.0-rc.2`, add rc.1 and rc.2 to the Linux/Windows compatibility matrix, and update installation verification and version-boundary/V4 persistence regressions.
- 支持整个 DeepSeek Harness `0.2.0` 版本族，包含全部 Alpha、Beta、RC 和正式版；安装声明与启动检查统一采用 `>=0.2.0-0 <0.2.1-0`，无需为同属 `0.2.0` 的新版本逐个发布插件更新。保留旧宿主支持，修正新版消息来源格式，并更新兼容性测试。

## 0.2.92 - Unreleased

- Make Event extraction atomic, self-contained, and source-grounded, with descriptions for all eight core fields; remove Event narrative and confidence from extraction, retrieval, projection input, and UI/API output.
- Restrict extracted historical Event relationship IDs to the timeline supplied for that extraction call, including supersession, across all integrations and custom extractors.
- Keep legacy SQLite columns readable and strip retired fields from loaded Events and snapshots. Saving rewrites those legacy columns to summary and confidence 1; downgrading after a save does not restore the original narrative/confidence values.

## 0.2.89 - Unreleased

- Accept coherent DSH 0.1.7 hosts from rc.1 through the stable 0.1.7 release, including rc.2, without pinning every internal DSH package to one prerelease.
- Keep runtime checks for mixed DSH packages and incompatible Cordis or Schemastery versions; test rc.2 in the compatibility matrix.

## 0.2.87 - Unreleased

- Let the agent record durable long-term memories through `memory_remember`: each recording is written into a new isolated `agent_events` pool (schema v12) that mirrors the Event model, gets a synthetic `agent-memory:` provenance block, and projects into the Knowledge Graph.
- Resolve duplicates and conflicts before writing: exact and near duplicates reinforce the existing card, ambiguous overlap gets one synchronous model adjudication reusing the external-memory decision contract (add/merge/supersede/conflict/ignore with a non-destructive low-confidence downgrade), and clear-new facts write without a model call.
- Merge agent-recorded Events into retrieval through per-pool top-k lanes: the passive and agent pools are ranked independently and fused with weighted RRF, keeping `source: 'agent-recorded'` cards, cross-session persistence, and the `/api/stratagate/agent-memories` view; `agentMemoryRetrievalWeight` tunes the agent lane's share (0–5, default 1) and `agentMemoryEnabled: false` disables and unregisters the feature.

## 0.2.86 - Unreleased

- Register the chat memory tail with a stable list slot ID on DSH `0.1.7-rc.1` and derive its citation data from owner props, while retaining the older chain slot path. This also allows the StrataGate Settings section to finish registering. Chat citation registration now degrades independently with a console warning if the optional host slot fails, keeping Settings available.

## 0.2.85 - Unreleased

- Add explicit support for DSH `0.1.7-rc.1` and its host-provided runtime package family, including Cordis `4.0.4` and Schemastery `3.18.4`.
- Adapt the in-chat settings controls to DSH's profile-backed config forms while retaining the earlier settings service on supported older hosts. Keep the live reasoning-effort preference effective without restarting the plugin.
- Validate the legacy citation bridge as a V1 Session generation before DSH continues its V4 migration; preserve the original V0 log and its recovery receipt.
- Extend the compatibility matrix and clean-install smoke checks to the 0.1.7 host.

## 0.2.84 - 2026-09-25

- Clarify the Block Summarizer's L0-L2 layered memory output, source attribution, uncertainty, and length guidance.
- Use a high-recall `shouldExtract` pre-screen so plausible long-term Events reach the Event Extractor, and describe L0 tags as topical labels for rapid recognition.

## 0.2.83 - 2026-09-24

- Move Persistent Profile to a compact primary tab with grouped, single-field editing.
- Keep the visible Profile current with lightweight polling, and reject stale same-field Settings saves without overwriting Agent or maintenance changes.
- Add an independent visible reasoning language preference alongside the final answer language, with nine fixed Profile fields and no change to the overall budget.

## 0.2.82 - 2026-09-23

- Add a global, eight-field Persistent Profile that enters every model call without retrieval, with one-field Settings and `memory_profile_update` edits.
- Track Profile changes in SQLite and safely compress existing Profile wording in a bounded background maintenance pass.

## 0.2.81 - 2026-09-23

- Bound Event extraction history to eight relevant and four recently formed Events, excluding forgotten and archived memory while keeping superseded history eligible.

## 0.2.79 - 2026-09-22

- Keep background Block summary, Event extraction, and Graph projection jobs pending without consuming attempts until the selected DSH model adapter is registered, then resume them immediately after adapter updates.
- Retry a raced `NO_ADAPTER` model call once outside Core's existing three-attempt task budget, while preserving the normal terminal behavior for genuine model failures.

## 0.2.78 - 2026-09-21

- Derive Block summaries and Events from a provenance-preserving compact view of L5 messages, omitting large code and bounding oversized tool payloads while keeping full raw evidence in L5.
- Preserve message IDs and validate Event `sourceMessageIds` against the original L5 block so tool-trace compaction does not weaken evidence links.

## 0.2.77 - 2026-09-21

- Treat an empty Event store as a normal idle state so a new workspace no longer reports an unfinished 0/0 knowledge graph update.

## 0.2.76 - 2026-09-20

- Track exact Event provenance for Graph node names, aliases, and tags without changing the SQLite schema, while keeping legacy metadata visible only when every potential source remains exposable.
- Prevent hidden or unproven metadata from driving entity merges, citations, adopted names, search claims, or automatic context, and keep canonical-name evidence attached to the name it actually supports.
- Preserve Fact key/value record boundaries during temporal search so unrelated fields cannot manufacture a current or historical match, while retaining legitimate multi-record queries.

## 0.2.75 - 2026-09-20

- Keep feedback reports local until the user explicitly pastes them, with stronger credential redaction, privacy-safe Issue URLs, and reliable clipboard, popup, and draft-save failure handling.
- Make feedback draft updates patch-oriented while treating an explicitly saved Markdown body as authoritative, so stale structured fields cannot reappear.
- Patch only real top-level canonical feedback sections while preserving custom sections, inline lookalikes, indented code, and correctly matched fenced code blocks.

## 0.2.74 - 2026-09-19

- Separate short-term memory compression, long-term memory extraction, and knowledge graph update status in the UI.
- Distinguish active, retryable, terminal-failed, completed, and blocked work while preserving manual retry behavior.
- Add stage-specific status details and regression coverage for memory derivation and graph migration states.

## 0.2.72 - 2026-09-18

- Filter the Event timeline by query, time, entity, type, and status before calculating totals and applying pagination, and refresh the view when filters change.
- Isolate DSH compatibility dependency trees and verify package peers against the matrix-specific host root.

## 0.2.73 - 2026-09-18

- Add exact runtime-family support for `@deepseek-ai/dsh@0.1.6-alpha.1`, including its `0.1.6-alpha.1` internal DSH and Session Format packages while retaining the existing 0.1.2 and 0.1.5 families.
- Strengthen the clean-install smoke gate with a live StrataGate Admin API probe, 0.1.6 legacy Session migration coverage, and a negative case proving that an optional plugin load failure cannot pass merely because the DSH Web Host remains available.
- Document that DSH 0.1.6's official DeepSeek profile may enable Session Log request metadata by default; StrataGate does not change that host setting.

## 0.2.71 - 2026-09-15

- Persist each Event's formation turn in the version 11 storage schema and migrate reliable legacy values from source Blocks, keeping decay and adoption trajectories anchored to the Event's actual lifecycle.
- Rework Event details and citations with formation metadata, participant links and aliases, complete adoption history, and responsive memory-weight trajectory charts with explicit provenance and fallback states.
- Harden release-candidate verification by staging temporary packages outside the repository and deriving the tarball name and supported DSH compatibility matrix from the package manifest.

## 0.2.70 - 2026-09-14

- Bound Graph and Element projection work to three attempts with persisted retry timing, terminal failure handling, pending-job priority, and upgrade-safe normalization for existing Graph jobs.
- Reduce Graph projection context and output size, avoid duplicate Graph calls after max-token truncation, and make scheduled versus terminal retries explicit in the status UI.

## 0.2.69 - 2026-09-14

- Clearly separate retrieved memory candidates from the memories actually adopted by an answer, with compact answer-tail citations and an expandable, Evidence Gate-aware multi-round retrieval trace.
- Add per-Event memory weight trajectories derived from persisted adoption receipts and the existing decay function, including current weight and adoption metrics without treating retrievals as reinforcement.

## 0.2.68 - 2026-09-14

- Reorganize Advanced Settings into Memory Configuration, Data & Storage, and Runtime & Diagnostics while keeping existing memory and diagnostic behavior intact.
- Show the resolved StrataGate data directory with copy and native folder-open actions, and move raw data, system status, usage records, and background jobs into their corresponding advanced sections.

## 0.2.67 - 2026-09-13

- Repackage the current StrataGate settings and display-preference release as npm package `0.2.67`.

## 0.2.66 - 2026-09-13

- Add an independent persistent-memory worker that scans every namespace and consumes pending or retryable Summary, Event extraction, and Graph projection jobs without waiting for a new host session event.
- Reorganize More into four clear entry points, add global display-only controls for short-term Block and retrieval status UI, surface diagnostics under Advanced Settings, and show the package-derived plugin version with lightweight contribution links.

## 0.2.65 - 2026-09-13

- Replace the competing processing and retry banners with one actionable memory status bar. Normal background organization now uses the informational accent, retryable failures use warning styling, and concurrent states share one summary and status-page entry point. The detail view groups work by conversation and turn range, shows the three user-facing processing stages, keeps technical job data collapsed, and counts distinct conversation fragments instead of internal jobs.
- Keep that detail view truthful during an in-place upgrade: recover visible conversation progress from legacy Block data when possible, identify client/server version skew, and show an explicit restart notice instead of incorrectly claiming that no work is pending.
- Include the plugin version in Dashboard cache validators so an upgraded server cannot return `304 Not Modified` for a page still holding the previous version's status payload.

## 0.2.64 - 2026-09-12

- Separate read-only status refresh from targeted retries for Block Summary, Event extraction, and Graph projection failures. The status page now lists every failed job with Block and conversation context, attempt count, retry time, latest error, visible progress, and durable retry failure feedback.
- Render short-term Block status only in the corresponding turn's content flow, so it scrolls with the conversation instead of staying beside the composer. Add a persistent Advanced Settings switch that hides this status without disabling memory capture or processing.

- Run folded-turn ingestion on a count-triggered, per-session background drain so the agent hot path does not wait for memory processing; failed and unprocessed turns are restored in order for a later retry or explicit flush.
- Keep automatic long-term-memory retrieval keyed to the current user message, avoiding stale previous-topic context during consecutive conversations.
- Safely omit `reasoningEffort` when model capability lookup fails or times out, and emit at most one fallback warning for each provider/model route.
- Expose the `structuredReasoningEffort` policy (`auto` or `force-off`) as a user-editable plugin setting; unsupported `force-off` requests fall back to the model default instead of failing the structured call.
## 0.2.63 - 2026-09-12

- Make DSH core packages host-provided optional peers instead of profile-local plugin dependencies. The new `stratagate-dsh-repair` command moves old hoisted DSH peers into a recoverable profile backup before startup; a bootstrap resolver then forces StrataGate's own imports through DSH's installation-owned fallback, and unsupported host families fail fast with a diagnostic.
- Add a safe bridge for v0 sessions containing the retired `stratagate/memory-citations` event. The original generation remains untouched and a recovery receipt records both hashes.
- Formally test the complete DSH `0.1.2-rc.1` family and DSH `0.1.5-rc.1` with its real `0.1.5-rc.2` internal dependency tree.

## 0.2.60 - 2026-09-08

- Queue folded turns on a count-triggered, per-session background drain with bounded retry backoff; failed batches are restored in order and a later explicit flush can recover them without losing memory.
- Keep automatic long-term-memory retrieval keyed to the current user message, avoiding stale previous-topic snapshots during consecutive conversations.
- Expose the structured reasoning-effort policy through DSH settings; capability lookup failures now conservatively omit `reasoningEffort`, and each provider/model route emits at most one fallback warning.
- Migrate the Web client from the removed `conversationEvents` service to `uiConversation.events`, adopt the new Session snapshot and branded-sequence APIs, and update the supported DSH baseline to `0.1.2-rc.1`.

## 0.2.59 - 2026-09-08

- Increase the structured model task timeout from 45 to 120 seconds so Event extraction has enough time to complete on slower model responses.

## 0.2.58 - 2026-09-08

- Style normal background memory processing with the blue informational theme, reserving red danger styling for failures.

## 0.2.57 - 2026-09-07

- Add an explicit per-Block Summary retry action for terminal failures, with affected conversation details and separate status refresh behavior.
- Give a user-requested retry a fresh bounded attempt budget while preserving raw conversation data and continuing downstream Event and graph processing only after Summary succeeds.

## 0.2.56 - 2026-09-07

- Include Block Summary failures in workspace alerts, diagnostics, and system status instead of reporting only downstream Event and graph jobs.
- Derive pending Block presentation from the persisted Summary job and use workspace-wide job totals on the system page.

## 0.2.55 - 2026-09-07

- Let the Agent unobtrusively offer a local feedback draft only for clear, unresolved or disruptive errors, with conversation-scoped suggestion and problem deduplication enforced by prompt instructions.
- Keep direct feedback requests authorized and unrestricted while preserving fact-only drafts, manual submission, and clickable local draft links.

## 0.2.54 - 2026-09-07

- Keep the virtualized short-term memory dock below host overlays and hide it while a visible modal dialog such as Settings is open.

## 0.2.53 - 2026-09-06

- Prefer DSH's formal `settingsNavigation.openSection()` contract when opening a prepared Feedback draft, while retaining the HTTP deep link and legacy rc.7 navigation as compatibility fallbacks.
- Replace the permanently expanded Feedback report with an on-demand preview that shares the exact generated report snapshot used for clipboard copy and diagnostic download.
- Keep real report, diagnostic-log, and Memory content out of GitHub Issue URLs; prefill only the optional title and a generic HTML paste instruction.

## 0.2.52 - 2026-09-05

- Return the Feedback draft entry as an absolute link derived from DSH's active Web server port, so the conversation renderer keeps it clickable without hardcoding a port.

## 0.2.51 - 2026-09-04

- Keep the current short-term memory Block status visible above the composer when its inline conversation row scrolls out of view or is virtualized away.
- Show explicit open, sealed, compressing, failed, and compressed L0-L5 states while retaining expandable read-only Block details.
- Reuse the existing session feed and browser observers without adding runtime dependencies.

## 0.2.50 - 2026-09-04

- Keep feedback reports local instead of placing diagnostics, conversations, errors, or graph data in GitHub Issue URLs.
- Add a read-only report preview, clipboard-assisted Issue flow, and an exact UTF-8 diagnostic file download fallback.
- Build diagnostics from explicit field allowlists, preserve full report content, and warn users before including potentially private memory data.
- Add the local-only `feedback_prepare` Agent tool and editable AI-assisted feedback drafts in the feedback page.
- Detect explicit StrataGate tool, ingestion, Block derivation, and Graph projection failures for a short temporary Agent suggestion, with a global five-day cooldown.
- Keep GitHub submission manual and keep diagnostic logs and memory data opt-in.

## 0.2.48 - 2026-09-03

- Replace the short-term memory floating inspector with quiet, expandable Block status rows inside the conversation flow.
- Show persisted Turn ranges, the actual decayed L0-L5 layer, server-estimated layer token sizes, and read-only layer previews for the active DSH session.
- Restore sealed Block rows when the lightweight client consumes the paginated `memories(kind=blocks)` response.

## 0.2.47 - 2026-09-02

- Package the ordered, per-tool retrieval visualization as a new installable DSH release.

## 0.2.46 - 2026-09-02

- Show a quiet, expandable answer-tail retrieval receipt when matching memories were checked but not adopted, preserving each tool retrieval as an ordered group with separately numbered candidates and on-demand source details.

## 0.2.45 - 2026-09-02

- Show a quiet answer-tail retrieval note when matching memories were checked but not adopted.

## 0.2.44 - 2026-09-02

- Fuse BM25 and structured Event/Element relevance with the existing adoption-based time-decay ranking, without admitting irrelevant recent memories.

## 0.2.43 - 2026-09-01

- Simplify adopted-memory citations with compact answer-tail summaries, collapsed related/source details, and explicit context-use labels.
- Render adopted Knowledge Graph references as focused neighborhoods and show all Block levels while highlighting only the adopted level.

## 0.2.42 - 2026-09-01

- Restore live assistant rendering on DSH `0.1.0-rc.7` by publishing memory-citation location data under the registered conversation kind.
- Derive answer-tail citations from supported `memory_record_use` tool call and result events instead of persisting an unsupported custom session event.
- Preserve read compatibility for legacy citation events while allowing migrated session history to replay without refresh-only failures.

## 0.2.41 - 2026-09-01

- Render program-owned Event, Knowledge Graph, and Block citations under the exact assistant answer that adopted them through `memory_record_use`.
- Preserve adopted evidence kind, source reference, Block level, and expansion state in durable usage audits and session history.
- Open citation details directly from the answer tail, including the selected memory content and its source conversation.

## 0.2.40 - 2026-08-31

- Make Knowledge Graph limits explicit, render the top 100 nodes by default, and let users reveal 100 more at a time.
- Add total-aware pagination for Events and Blocks in 40-item pages and usage audits in 100-item pages.

## 0.2.39 - 2026-08-31

- Preview external-memory imports without writes, skip exact duplicates deterministically, and ask the configured model to adjudicate Top-K local matches.
- Apply high-confidence decisions automatically while requiring confirmation only for low-confidence candidates.
- Commit imports atomically and support undoing a committed import batch, including affected Event relationships and derived projections.
- Keep model adjudication outside storage revision ownership, then reload and retry only the short idempotent commit so concurrent writes cannot fail a running import.
- Persist external-memory analysis jobs with per-candidate progress, recover malformed exports through a model fallback, and resume progress plus low-confidence review after reopening the import page.
- Keep import status polling alive across transient network failures, reload stale active namespaces before retry, and resume background adjudication from the latest SQLite revision after concurrent memory writes.

## 0.2.37 - 2026-08-29

- Seal each completed Block immediately with deterministic L3-L4 and permanent L5, while keeping model-pending Blocks out of decay and native-surface replacement until L0-L2 and Event processing both complete.
- Add persisted summary jobs, bounded exponential retries, and SQLite schema v9 migration so derivation failures cannot lose turns, receipts, or block later sealing.
- Resolve exact-model `reasoningEffort: off` support, fall back once on explicit rejection, cache negative capability by route, and bound structured tasks by output tokens and a hard timeout.

## 0.2.36 - 2026-08-28

- Make completed conversation turns per Block editable in Advanced Settings, persist it globally, and suggest an optional λ adjustment that preserves decay speed per turn.

## 0.2.35 - 2026-08-27

- Return compact Event, Knowledge Graph, and raw-memory search cards while keeping full details in expand tools.
- Rename tool-facing ranking output to `rankScore` and document that it is not confidence or factual accuracy.
- Filter relation-only Knowledge Graph matches, report matched fields, and preserve distinct same-name entity types.

## 0.2.34 - 2026-08-27

- Add explicit `session` and `namespace` scopes to block and raw-memory retrieval.
- Return namespace, thread, counts, and machine-readable empty reasons for block queries.
- Keep session namespace isolation and make open-tail and cross-thread empty results explainable.

## 0.2.33 - 2026-08-27

- Keep concurrent retrieval batches independently addressable through optional `batch_id` parameters on assessment and usage recording while preserving latest-batch defaults for sequential calls.
- Report every assessment rejection and aggregate all invalid usage refs with batch status, available refs, and adopted refs; zero-use audits now retain the real batch ID.

## 0.2.30 - 2026-08-25

- Add compact minus, slider, and plus controls to the Knowledge Graph for faster zoom adjustments.
- Synchronize the visible zoom control with mouse-wheel zoom while keeping button and slider zoom centered on the graph canvas.

## 0.2.29 - 2026-08-25

- Keep the long-term memory explorer fixed to the browser viewport by removing transforms from its animated content ancestor.
- Add regression coverage for the full-screen positioning contract.

## 0.2.28 - 2026-08-25

- Refine the DSH Memory UI with clearer brand, navigation, hierarchy, spacing, and interaction states while retaining native DSH theme tokens.
- Add restrained view, Block expansion, graph layout, detail panel, popover, and skeleton-loading motion with reduced-motion support.
- Improve keyboard focus visibility, active navigation semantics, meaningful mascot alternative text, and tactile hover and pressed feedback.

## 0.2.27 - 2026-08-25

- Add optional semantic Tags to newly projected Knowledge Graph nodes for search, filtering, and understandable group names while keeping Node Type unchanged.
- Detect dynamic communities with seeded, weighted Leiden using active edges, relationship density, shared Events, Node Type, and Tags; Tags only strengthen existing structural affinity.
- Render ephemeral Cluster compound nodes with Cytoscape.js and fCoSE for clearer separation, overlap avoidance, pan/zoom, and relationship highlighting.
- Keep existing graph snapshots untouched: the projector version is unchanged, no historical Events are requeued, and nodes without Tags continue to render and cluster normally.

## 0.2.26 - 2026-08-25

- Size Knowledge Graph nodes by their long-term importance using supporting Events, active relationships, sustained recent activity, and current-workspace affinity.
- Keep node sizing stable across search and type filters by deriving importance from the complete graph snapshot.
- Preserve selection as an independent outline and glow treatment instead of temporarily enlarging the selected node.

## 0.2.25 - 2026-08-24

- Send every sealed conversation Block through its current decayed L0–L5 representation instead of a fixed L0/L1/L2 checkpoint.
- Re-replace native DSH Block checkpoints when decay, a manual lift, or the global decay coefficient changes their active level.
- Keep the original surface range shadowed, the unsealed open tail and tool chain native, and automatic system context limited to activated cross-conversation long-term memory.

## 0.2.24 - 2026-08-24

- Make the Knowledge Graph and Event Timeline fill the plugin width instead of reserving a permanent detail column.
- Add lightweight node and event detail bubbles, including hover persistence for timeline previews and summary-first event rows.
- Collapse advanced filters behind a compact toolbar control and move complete relationships, evidence, and exploration into full-screen views.

## 0.2.23 - 2026-08-24

- Replace each newly sealed conversation range on the native DSH surface with its compressed StrataGate Block summary, allowing `deriveMessages()` to shadow the corresponding raw messages while preserving the append-only evidence log.
- Keep unsealed open-tail messages and their tool-call/result chains in native DSH history instead of serializing them into the dynamic system context.
- Restrict automatic dynamic context to activated long-term memory from other conversations, preventing current conversation content from appearing in both native messages and the system prompt.

## 0.2.22 - 2026-08-24

- Replace the visible Element-card long-term memory model with an Event-backed Knowledge Graph of stable nodes and directed edges.
- Add the Knowledge Graph / Event Timeline settings views, evidence navigation, canonical Event types, and stable participant node references.
- Rebuild legacy Event history in small, prioritized, persisted, resumable background batches with projector-version tracking.

## 0.2.21 - 2026-08-24

- Use the current DSH Workspace session list and latest persisted DSH titles as the conversation selector source of truth.
- Recover pre-thread legacy conversation boundaries from ingestion receipts and render mixed legacy Blocks as read-only virtual fragments without rewriting SQLite.
- Add More → Feedback & Support with privacy-safe diagnostics, opt-in logs and memory data, GitHub Issue/Feature Request links, and Discussion Q&A.
- Retry transient read-only browser fetch failures and identify the failed StrataGate endpoint in diagnostics.

## 0.2.20 - 2026-08-24

- Redesign Short-term Memory around a per-conversation oldest-to-newest Block distribution, a dedicated horizontal rail, sealed Block distances, and a distinct open Block state.
- Expand Blocks inline into ordered L0–L5 previews with current-level highlighting and viewport-level, scrollable full-content hover cards that are not clipped by Settings.
- Keep only one layer menu open, offer expansion only for deeper layers, and distinguish user, Agent, and legacy expansion markers.
- Migrate storage to schema v7 to persist the source of each Block lift without mislabeling Agent retrieval as a user action.

## 0.2.19 - 2026-08-23

- Make the global Block decay coefficient λ editable in Advanced Settings with `0.05` steps, immediate application to existing workspaces, persistence across restarts, and inheritance by future workspaces.
- Show actual workspace names instead of internal namespace hashes and rename the current-project label to current workspace.
- Unify the settings page branding as `StrataGate-AgentMemory`, restore the mascot, and show a right-aligned genuine memory-use count with a GitHub Star link.

## 0.2.18 - 2026-08-23

- Match the Memory settings UI to DSH's resolved light, dark, or system appearance through the official semantic theme tokens.
- Remove the independent dark palette so the plugin background and controls no longer differ from the surrounding DSH settings panel.

## 0.2.17 - 2026-08-23

- Define Block age as the per-session distance from the latest sealed Block, so open-tail turns no longer decay Block detail.
- Add the configurable `blockDecayLambda` setting with a default of `0.3`; smaller values decay more slowly, and values above `0.4` are not recommended.
- Migrate SQLite storage to schema v6 and convert legacy turn anchors to per-thread Block positions without deleting existing memory.

## 0.2.16 - 2026-08-21

- Isolate open tails, Block sealing, decay, and automatic Block context by DSH session while keeping Events and Elements project-scoped for cross-session recall.
- Migrate SQLite storage to schema v5 with optional thread ownership on raw messages and Blocks; pre-v5 Blocks remain unowned archival provenance instead of being injected into new sessions.

## 0.2.15 - 2026-08-21

- Disable reasoning for internal structured memory workers because the current DSH adapters do not map `tool_choice` to the provider request.
- Keep strict native tool-call validation with a legal JSON fallback for adapters that expose tools but not forced tool selection.

## 0.2.14 - 2026-08-21

- Force each internal structured worker to target its one required tool when the provider supports the OpenAI-compatible `tool_choice` request field.
- Preserve the active session's reasoning effort on auxiliary memory-model calls instead of silently falling back to the provider default.
- Add regression coverage for forced tool selection and reasoning-effort propagation.

## 0.2.13 - 2026-08-21

- Run block summarization, event extraction, and element projection through single-purpose native tool calls with strict argument schemas.
- Keep reasoning/text blocks as diagnostics only instead of parsing them as memory results.
- Report internal structured-worker failures with the expected tool name so they are not mistaken for memory search argument failures.

## 0.2.12 - 2026-08-21

- Inject the complete open tail, every sealed Block at its current decay-pointer level, and a bounded set of activated Events and Element facts before each main-model call.
- Build activation queries from the current user message plus the latest two open-tail turns, retaining BM25 as the relevance gate and fusing relevance with existing memory weights through RRF.
- Keep automatic context read-only with respect to adoption: it never calls `recordMemoryUse`, increments `mentionCount`, or changes `lastAdoptedTurn`.
- Require every explicit retrieval batch to finish with `memory_record_use`: selected evidence refs reinforce only their own cards once, while an empty list records a zero-increment receipt and allows the turn to finish.
- Enforce unresolved retrieval accounting at DSH's turn-stopping boundary instead of relying only on prompt compliance.
- Close namespace storage when pending-work initialization fails so a retry does not leak a SQLite handle.

## 0.2.11 - 2026-08-21

- Recover a namespace after pending-work initialization fails instead of caching a rejected runtime promise.
- Distinguish intentionally skipped extraction from Blocks waiting for extraction.

## 0.2.10 - 2026-08-21

- Keep readable memory data visible when one administrative read fails.
- Refresh the Memory UI automatically and distinguish waiting Blocks from active processing.
- Prevent persisted ingestion failures from turning concurrent administrative reads into transient HTTP errors.

## 0.2.9 - 2026-08-20

- Force element projection responses to be JSON-only and require changes for identifiable entities.
- Recover structured JSON after model reasoning text and validate required response fields before accepting it.
- Surface empty element projections with an explicit event-count diagnostic and retry historical skipped extraction jobs on startup.
- Show a red in-progress banner with a loading indicator while block, event, or element memory processing is active.

## 0.2.8 - 2026-08-20

- Increase model output and retry limits to 10,000 tokens.
- Normalize generated timestamps to UTC+8 and treat truncated extraction responses as failures.

## 0.2.7 - 2026-08-20

- Make extractor context target-first: target retains L5 evidence while neighboring blocks provide only L2 context.
- Add an explicit target source-message allowlist and reject empty extraction results as failed work instead of silently skipping them.
- Add a bounded `resumePendingWork({ retrySkipped: true })` path for repairing historical skipped extraction jobs.

## 0.2.6 - 2026-08-20

- Redesign the Memory UI around Long-term Memory, Recent Memory, and More for narrow DeepSeek plugin windows.
- Present Events as long-term memories, Elements as related-item details, and Blocks as recent memories without changing extraction logic.
- Add user-facing organization states, reassuring failure messaging, memory-first search, and responsive light/dark layouts.
- Move system status, usage audit, raw data, model responses, and advanced settings out of the primary experience.

## 0.2.5 - 2026-08-20

- Republish the successful-response history and diagnostics as a distinct installable package version.

## 0.2.4 - 2026-08-20

- Republish the complete error-retention and 10,000-token default configuration as a distinct installable package version.

## 0.2.3 - 2026-08-20

- Improve model JSON recovery for reasoning-only, truncated, BOM-prefixed, and explanatory responses.
- Include bounded raw-response diagnostics when extraction or projection parsing fails.
- Preserve complete failure details for copying while showing only a 500-character preview in the Memory UI.
- Raise the default memory model output budget to 10,000 tokens.
- Retain the five most recent successful memory-model responses per namespace for diagnostics.

## 0.2.2 - 2026-08-19

- Retry malformed or truncated model JSON once with a correction instruction and parse balanced JSON values safely.
- Change the DeepSeek Harness block size default from four to six turns while keeping `blockTurnSize` configurable.
- Redesign the read-only Memory UI with pipeline health, visible block cadence, responsive metrics, and failed-job diagnostics.

## 0.2.1 - 2026-08-18

- Make marketplace, npm, and README descriptions match common agent searches for user preferences, project decisions, cross-session memory, and source-traceable recall.
- Show a dismissible GitHub Star invitation after StrataGate memory has been used in three evidence-backed answers.

## 0.2.0

- Add a read-only StrataGate Memory page for namespaces, Events, Elements, Blocks, source messages, and usage audits.
- Persist the Evidence Gate decision and evidence references with each use receipt.
- Add package-content, clean-install, Node, and DeepSeek Harness compatibility checks.

## 0.1.0

- Initial DeepSeek Harness integration with automatic ingestion, retrieval, expansion, evidence assessment, and use-only reinforcement.
# 0.2.32

- Redesign external AI memory import as a two-step modal with the complete export prompt, one-click copy, JSON validation, and direct import.

# 0.2.31

- Add v2 external AI memory export/import flow with time-safe candidate parsing and Event adjudication support.
