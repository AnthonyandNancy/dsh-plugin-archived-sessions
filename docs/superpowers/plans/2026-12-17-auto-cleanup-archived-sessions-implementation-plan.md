# Auto Cleanup Archived Sessions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在“归档会话”设置页提供可持久化的每日自动清理配置，并由 Host 侧用低占用的一次性 `setTimeout` 调度器每天清理归档时间超过阈值的已归档会话。

**Architecture:** 复用现有 `ArchivedSessionsService.deleteOne()`、`SessionLogDeleter.remove()` 与 `ArchiveCompatibilityAdapter.removeFromArchiveSet()` 完成实际删除；通过 `workspace/session-archived` / `workspace/session-unarchiving` 事件维护 `sessionId → archivedAt`；通过独立的自动清理配置存储保存“每日时间 + 最晚可清理天数 + 启用状态”；调度器只计算下一次本地时间、到点读取配置和归档时间、执行一次清理、再安排下一次单次 `setTimeout`，不使用轮询。持久化优先使用 DSH 0.3 的 `ctx.storageDomain`，该服务通过能力探测/可选接入，缺失时明确降级，不影响插件启动与现有功能。

**Tech Stack:** TypeScript、Cordis `Context` / `Service` / `ctx.effect` / `ctx.inject`、Typert Remote、React + `@deepseek-ai/dsh-client-ui-primitives`、Node.js `setTimeout`、`zod`、DSH `storageDomain`（可选）

## Global Constraints

- 只实现自动清理及设置配置所需的最小改动，不顺手重构现有归档、恢复、列表、工作区删除逻辑。
- 禁止常驻轮询和高频全量扫描：不得使用 `setInterval`，调度器只能使用一次性的 `setTimeout`，每次触发后重新计算下一次本地时间。
- 实际删除必须复用 `deleteOne()` / `SessionLogDeleter.remove()` / `ArchiveCompatibilityAdapter.removeFromArchiveSet()`，不得新增第二条文件删除路径。
- 必须跳过 live/running 会话；单条删除失败不得阻止其余候选继续处理。
- 不删除未归档会话、不删除工作区注册、不删除项目目录。
- 归档时间不能由 `createdAt` 或 `lastActivityAt` 冒充；没有归档时间记录的存量归档会话不得自动删除。
- 新增能力不得破坏 DSH 0.1.7 / 0.2.x / 0.3 兼容性：不能用版本号字符串判断能力；`storageDomain`、settings、归档事件必须分别探测，缺失时降级。
- 不修改 `src/host/session-log.ts` 的文件白名单、根目录校验和重试语义。
- 保持现有代码风格、locale key 结构、Typert Remote 契约与静态守卫约束。
- 持久化读写不得直接调用 `fs` 写文件；遵循现有 `tests/static.test.ts` 的“no direct storage writes”约束。
- Host 侧配置或归档时间存储初始化失败时只能降级并记录日志，不能阻止 `ArchivedSessionsService` 启动。

---

## 1. Goal

### 修改目标

1. 在“归档会话”设置页新增自动清理配置区：
   - 启用/停用开关；
   - 每天清理时间（`HH:mm`，24 小时制）；
   - 最晚可清理时间（仅清理归档超过 N 天的会话，N 固定支持 `1/3/7/14/30/60/120` 天）；
   - 保存按钮、保存中/成功/失败状态、下一次计划执行时间展示。
2. Host 侧新增自动清理调度器：
   - 按配置的本地每日时间执行一次；
   - 仅删除“归档时间早于/等于当前时间减去 N 天”的归档会话；
   - 清理结束后自动安排下一次单次触发；
   - 配置修改后取消旧 timer 并重排；
   - 插件卸载/销毁时清理 timer。
3. 持久化：
   - 自动清理配置；
   - 归档会话的 `sessionId → archivedAt` 记录。
4. 在归档、恢复、单条删除、工作区批量删除、自动清理成功后维护归档时间记录。

### 不包含哪些内容

- 不新增按周/按月调度、cron 表达式、多任务调度器或通用后台任务框架。
- 不修改 `SessionLogDeleter` 的删除算法，不新增文件删除入口。
- 不清理未归档会话，不递归清理 subagent 子会话，不删除工作区注册/目录。
- 不修改现有六个 Remote endpoint 的返回含义；只新增自动清理配置相关 endpoint。
- 不处理跨进程配置同步；以 Host 持久化记录和本次进程内调度器重排为准。

### 成功标准

- 设置页可加载、编辑、保存配置；刷新/重启后配置仍在（运行时提供持久化能力时）。
- 到设定本地时间只执行一次清理并安排下一次；源码中无 `setInterval`，不出现重复 timer。
- 归档时间未达到阈值的会话、live/running 会话、未归档会话、无归档时间记录的存量会话均不被自动删除。
- 恢复、手动删除、自动清理后对应归档时间记录被清理。
- 插件销毁后 timer 被取消且不再触发。
- 缺少 `storageDomain` 或设置持久化能力时插件仍能启动；现有列表/恢复/删除功能不受影响，自动清理降级并明确提示。
- 现有测试、类型检查、Typert contract 校验和构建均通过。

---

## 2. Current Understanding

### 当前实现方式

- **Host 服务入口**：`packages/dsh-plugin-archived-sessions/src/index.ts` 中的 `ArchivedSessionsService extends TypertRemoteService`。
  - 当前 `static inject = ['workspaceRegistry', 'sessionPersistence', 'sessions', 'agents']`。
  - 没有 `Config`、没有设置存储、没有定时器、没有归档时间记录。
  - 现有 Remote 端点：`list`、`details`、`restore`、`delete`、`deleteWorkspace`、`deleteWorkspaceRegistration`。
- **归档集合**：`ctx.workspaceRegistry.archivedSessionIds` 只返回 `readonly SessionId[]`；没有归档时间字段。
- **归档事件（可复用）**：DSH `WorkspaceRegistry` 声明并派发
  - `workspace/session-archived`（新归档一次后派发，参数 `{ sessionId }`）；
  - `workspace/session-unarchiving`（移出归档集合前派发，参数 `{ sessionId }`）。
- **持久删除链路**：
  - `ArchivedSessionsService.delete()` / `deleteWorkspace()` 最终调用 `deleteOne(sessionId)`；
  - `deleteOne()` 顺序为：归档集合检查 → running/live 检查 → `SessionLogDeleter.remove()` → workspace `detachSession()` → `ArchiveCompatibilityAdapter.removeFromArchiveSet()`；
  - `SessionLogDeleter` 位于 `src/host/session-log.ts`，已有根目录校验、文件名白名单、重试和幂等处理；
  - `ArchiveCompatibilityAdapter` 位于 `src/host/compat/restore.ts`。
- **Client 侧**：
  - `src/client/ArchivedSessionsSection.tsx`：现有搜索、排序、分组、展开、恢复、删除、清空分组、移除工作区注册 UI；
  - `src/client/store.ts`：列表、详情、能力、删除后的本地列表状态；
  - `src/client/index.ts`：挂载 Remote、订阅 `ctx.workspaces.list` 刷新、注册 `settings.section`；
  - `src/client/locales.ts`：`zh` / `en` 文案。
- **UI 原语**：
  - `@deepseek-ai/dsh-client-ui-primitives` 提供 `Button`、`Input`（透传原生 `<input>` 属性）、`Switch`（`checked/onChange/label/disabled`）、`RiskConfirmation`；没有发现官方 Select 原语，时间输入可用 `<Input type="time" />`，天数选择可用原生 `<select>` 并沿用现有 inline style 风格。
- **Typert 契约**：`scripts/check-typert-contract.mjs` 当前硬编码现有 6 个 endpoint 的数量与名称；任何新增 Remote 方法都必须同步更新该检查脚本与生成产物。
- **测试约束**：
  - `tests/static.test.ts` 禁止 `setInterval` 以外？当前只明确禁止直接 fs 写和 fs 删除越界；本计划将新增禁止 `setInterval` 的守卫；
  - `tests/static.test.ts` 检查 `Host Remote source declares all six archived-session endpoints`，新增端点后需同步放宽/更新；
  - `tests/service.test.ts` 直接构造 `ArchivedSessionsService(ctx)`，fake context 需要继续兼容新增的可选能力。

### 数据流 / 调用链

```text
Settings UI (ArchivedSessionsSection)
  → ArchivedSessionsStore
    → Typert Remote archivedSessions/<existing> | <cleanup settings endpoints>
      → ArchivedSessionsService (Host)
        → ctx.workspaceRegistry.archivedSessionIds
        → ctx.sessionPersistence.listSnapshots()/list()/readFrom()/open()
        → ctx.sessions / ctx.agents
        → SessionLogDeleter.remove()
        → workspace.detachSession()
        → ArchiveCompatibilityAdapter.removeFromArchiveSet()
```

新增链路：

```text
workspace/session-archived ──→ ArchiveTimeStore.recordArchived(sessionId, now)
workspace/session-unarchiving ──→ ArchiveTimeStore.forget(sessionId)

AutoCleanupScheduler
  → 计算下一次本地时间（单次 setTimeout）
  → 到点读取 CleanupSettings + ArchiveTimeStore.snapshot()
  → 过滤：仍在 archivedSessionIds + 有 archivedAt + now-archivedAt >= N天 + 非 running/live
  → 逐条调用 ArchivedSessionsService.deleteOne()
  → 成功后 ArchiveTimeStore.forget()
  → 重新安排下一次单次 setTimeout
```

### 已确认的影响范围

- 修改：`src/index.ts`（生命周期、归档事件订阅、Remote 配置读写、已有删除/恢复后的归档时间清理）。
- 新增 Host 模块：`src/host/archive-time-store.ts`、`src/host/cleanup-settings.ts`、`src/host/auto-cleanup.ts`。
- 修改：`src/types.ts`（配置、调度状态、Remote Wire 类型）。
- 修改：`src/client/store.ts`、`src/client/index.ts`、`src/client/ArchivedSessionsSection.tsx`、`src/client/locales.ts`。
- 修改：`scripts/check-typert-contract.mjs` 与对应测试（新增 endpoint 后）。
- 修改：`package.json` 的 `test` 脚本、`tsconfig.build.host.json` 文件列表（新增 Host 文件）。
- 修改/新增测试：`tests/auto-cleanup.test.ts`、`tests/archive-metadata.test.ts`、`tests/service.test.ts`、`tests/store.test.ts`、`tests/static.test.ts`。

---

## 3. Implementation Steps

### Step 1: 建立归档时间存储模块

#### Target

- 新增：`packages/dsh-plugin-archived-sessions/src/host/archive-time-store.ts`
- 修改：`packages/dsh-plugin-archived-sessions/tsconfig.build.host.json`

#### Current Behavior

- 归档集合只有 `archivedSessionIds: readonly SessionId[]`。
- 系统没有任何地方记录会话何时被归档；`SessionHeader.createdAt` 是会话创建时间，`lastActivityAt` 是最后活动时间，不能替代归档时间。

#### Change

- 定义 `ArchiveTimeStore`，职责限定为：
  - `open(): Promise<void>`；
  - `recordArchived(sessionId: string, archivedAt?: number): Promise<void>`；
  - `forget(sessionId: string): Promise<void>`；
  - `get(sessionId: string): number | undefined`；
  - `entries(): ReadonlyMap<string, number>`；
  - `capability: 'storage-domain' | 'memory' | 'unsupported'`（按实际实现命名）。
- 持久化策略（不改依赖和构建架构前提下）：
  - 优先使用运行时已有的 `ctx.get('storageDomain')`（或等价可选访问）打开一个独立的小 domain，记录 `sessionId → { archivedAt }`；
  - 该能力必须通过 `typeof` 方法探测和 `try/catch` 降级，不得在构造期硬失败；
  - 如果运行时没有 `storageDomain`，降级为仅内存 Map（配置/归档时间仅在当前进程有效），并在能力字段/日志中明确说明不可持久化；自动清理只在具备可靠持久化能力时启用，或在内存模式下标注限制。
  - 若采用 `storageDomain`，新增 domain 定义（schema + 版本）放在本模块内，使用本插件已有的 `zod` 依赖；不要新增文件系统写路径。
- 约定：
  - 没有记录的归档会话视为“归档时间未知”，`get()` 返回 `undefined`，不写入当前时间；
  - `recordArchived` 幂等：已有记录时不覆盖旧时间；
  - `forget` 幂等：不存在时 no-op；
  - 所有持久化写入失败时记录 warn/error，内存值保持或按明确策略回滚，不能静默假装持久化成功。

#### Reason

“只清理归档超过 N 天的会话”必须以真实归档时间为判断依据。没有可靠归档时间时删除会造成误删。

#### Risk

- `storageDomain` 不是当前插件既有依赖，且当前包未声明 `@deepseek-ai/dsh-storage-domain` 运行时依赖；因此不能直接 import 该包类型或运行 `defineDomain()`。计划要求使用运行时能力探测和本地 structural spec（仅依赖已有 `zod`），不新增包依赖；如果实现阶段发现运行时无法接受结构对象，应暂停并走 Plan Adjustment，而不是强行引入未声明依赖。
- 不同 DSH 版本可能不存在 `storageDomain`；必须 degraded 而不阻塞启动。
- 内存模式重启后数据丢失；UI 必须展示不可持久化状态，且不得在未知时间下删除。

#### Verification

- 单测：无存储能力时构造成功、`get()` 返回 undefined、`recordArchived`/`forget` 不抛异常。
- 单测：有 storage-domain fake 时 `recordArchived` 只写一次、`forget` 后删除、重新 open 能读回。
- 单测：写入失败不会导致异常传播到服务启动/删除主流程。
- 静态检查：模块内无直接 fs 写入。

---

### Step 2: 建立自动清理配置模型与存储

#### Target

- 新增：`packages/dsh-plugin-archived-sessions/src/host/cleanup-settings.ts`
- 修改：`packages/dsh-plugin-archived-sessions/src/types.ts`

#### Current Behavior

- 插件没有配置模型，也没有持久化清理设置的入口。
- 历史兼容运行时不保证存在 DSH `settings` / `storageDomain` 服务。

#### Change

- 定义配置类型：
  - `enabled: boolean`（默认 `false` 或按产品确认；在未明确前默认关闭，避免升级后自动删除）；
  - `dailyTime: string`，格式 `HH:mm`，默认如 `03:00`；
  - `maxAgeDays: 1 | 3 | 7 | 14 | 30 | 60 | 120`，默认 `30`（若产品未确认，采用保守默认并写入文档/测试）。
- 提供校验与归一化函数：
  - `parseDailyTime`：拒绝 `24:00`、`25:00`、`3:00` 等非法格式，只接受 `HH:mm`；
  - `isAllowedMaxAgeDays`：只接受固定集合；
  - `normalizeSettings`：字段缺失用默认值，非法输入拒绝更新（不覆盖旧有效配置）。
- 持久化策略与 Step 1 一致：通过运行时可选能力保存一个小型设置记录；无持久化能力时保留进程内配置并标记不可持久化。
- 定义读写接口：
  - `load(): Promise<CleanupSettings>`;
  - `get(): CleanupSettings`;
  - `update(patch: CleanupSettingsPatch): Promise<CleanupSettings>`；
  - `isPersistent(): boolean`；
  - `subscribe(listener)` 或等价变更回调，供调度器重排。
- 在 `src/types.ts` 增加对应 Wire 类型（字段必须 JSON-safe）：
  - `AutoCleanupSettings`
  - `AutoCleanupSettingsPatch`
  - `AutoCleanupSettingsView`（当前配置 + `persistent: boolean` + `nextRunAt?: number` + 最近一次执行摘要）
- 注意：不要为设置引入新的 npm 依赖；如需 schema 校验沿用仓库既有 `zod`。

#### Reason

配置必须可校验、可持久化、可跨 Host/Client 传输，并且修改后通知调度器重新计算下一次执行时间。

#### Risk

- 如果默认 `enabled: true`，老用户升级后可能被自动删除会话；必须默认关闭或等待用户显式开启。
- 无持久化能力时如果 UI 仍显示“已保存”，重启后会丢失；必须把 `persistent: false` 展示出来。
- 配置更新必须保留未修改字段，不能把整个 section 用默认值覆盖。

#### Verification

- 单测：默认值、合法输入、非法时间/天数拒绝。
- 单测：部分 patch 只更新指定字段。
- 单测：无存储能力时 `isPersistent() === false`，配置仍可在进程内读取。
- 单测：配置变更通知回调触发。

---

### Step 3: 实现单次定时调度器与纯计算函数

#### Target

- 新增：`packages/dsh-plugin-archived-sessions/src/host/auto-cleanup.ts`
- 修改：`packages/dsh-plugin-archived-sessions/tsconfig.build.host.json`

#### Current Behavior

- 插件启动后没有定时任务，也没有每日时间计算逻辑和清理批次状态。

#### Change

- 实现纯函数：
  - `nextRunAt(now: number, dailyTime: string): number`：按 Host 本地日历计算严格晚于 `now` 的下一次时间点（不用简单加 24 小时，正确处理当天已过/未过、跨月/跨年、DST）；
  - `isExpired(archivedAt: number, now: number, maxAgeDays: number): boolean`：`now - archivedAt >= maxAgeDays * 86_400_000`（明确阈值边界）；
  - `selectCandidates(input)`：输入当前归档集合、归档时间 map、`now`、`maxAgeDays`、`sessions`/`agents` 查询面；只返回仍在归档集合且 `archivedAt !== undefined` 且已过期且不在 running/live 的会话。
- 实现 `AutoCleanupScheduler`，依赖通过构造参数注入（便于测试 fake timers）：
  - `setTimeout` / `clearTimeout` 可注入，默认使用全局函数；
  - `now` 可注入，默认 `Date.now`；
  - 不依赖 `setInterval`。
- 调度器生命周期方法：
  - `start()`：加载配置；若未启用则只记录 `nextRunAt = undefined`；启用则计算并安排单次 timer；
  - `reschedule()`：清除旧 timer（若存在），按最新配置重新安排。若清理批次正在运行，设置 `reschedulePending` 标志，待当前批次完成后再安排，避免并行 timer；
  - `stop()`：设置 stopped 标志，`clearTimeout`，之后不再安排下一次；
  - `runNow()`（仅内部/测试用）：执行一次批次，供 timer 回调和测试调用。
- `runNow()` 行为：
  - 若已有批次在运行，直接返回已有 Promise，不重入；
  - 读取当前配置；若禁用则只记录状态不清理；
  - 读取 `archiveTimeStore`，构造候选；
  - 对每个候选调用传入的 `deleteSession(sessionId)`（由 `ArchivedSessionsService` 提供，内部走 `deleteOne()`）；
  - 成功：调用 `forget(sessionId)`，增加 `deletedCount`；
  - 运行中/live/已不存在：跳过并记录 `skipped`；
  - 单条删除抛错：捕获、记录、继续其他候选，汇总 `failed`；
  - 批次完成后更新 `lastRun` 摘要（时间、成功/跳过/失败数量/错误信息），如果未停止且仍启用则安排下一次单次 timer。
- 调度器对 `archivedSessionIds` 和 `agents`/`sessions` 的访问必须适配现有 `ArchivedSessionsService` 已使用的 runtime 形状，不能假设只有 0.3 才有新 API。

#### Reason

需求明确要求低占用、不能循环读取。单次 `setTimeout` + 到点一次性扫描 + 结束后重排是满足该约束的最小实现。

#### Risk

- `setTimeout` 最大延迟为 32 位有符号整数毫秒（约 24.8 天）；每日触发间隔通常小于该范围，但系统时间跳变/休眠恢复需要防御；可在 timer 回调中验证 `now >= scheduledAt` 并在时间变化时重算，而不能用短周期轮询。
- DST 切换可能导致某天的时间不存在/重复；`nextRunAt` 必须基于 `Date` 本地构造并取严格未来值，测试需覆盖。
- 若调度器停止时批次仍在执行，不得再安排下一次；`stop()` 与批次完成之间必须通过 stopped 标志隔离。
- `deleteSession` 失败不能造成归档时间被 `forget`；只有成功后才清理记录。

#### Verification

- 纯函数单测：
  - 当天时间未到 → 返回当天；
  - 当天时间已过 → 返回次日；
  - 23:59/00:00 边界；
  - 阈值刚好相等、少 1ms、多 1ms。
- fake timer 单测：
  - `enabled=false` 不创建 timer；
  - 到点触发一次，执行后只安排一次下一次；
  - `reschedule()` 清除旧 timer，最终只有一个 pending timer；
  - `stop()` 后 timer 不触发；
  - 批次运行中再次触发不重入；
  - 单条删除失败继续其他候选，且失败项不被 forget；
  - 无归档时间的存量项不被选中。
- 静态测试：`auto-cleanup.ts` 中不出现 `setInterval`。

---

### Step 4: 接入 Host 服务生命周期与归档事件

#### Target

- 修改：`packages/dsh-plugin-archived-sessions/src/index.ts`
- 修改：`packages/dsh-plugin-archived-sessions/src/types.ts`

#### Current Behavior

- `ArchivedSessionsService` 构造函数只创建 `archiveAdapter`、`sessionLogs`、`workspaceRegistrations`。
- 没有归档事件监听，没有归档时间维护，没有自动清理调度器，没有配置 Remote。
- `restore()` / `delete()` / `deleteWorkspace()` 成功后不会清理任何元数据（因为当前没有元数据）。

#### Change

1. **归档事件维护**：
   - 在 `ArchivedSessionsService` 初始化（构造或 `[Service.init]`，按当前 TypertRemoteService/Cordis 实际生命周期能力选择同步构造即可完成的路径）注册：
     - `ctx.on('workspace/session-archived', ({ sessionId }) => { void this.archiveTimes.recordArchived(sessionId) })`
     - `ctx.on('workspace/session-unarchiving', ({ sessionId }) => { void this.archiveTimes.forget(sessionId) })`
   - 监听器注册必须使用 Cordis fiber 生命周期；若 `ctx.on` 在当前构造阶段不可用，则通过 `ctx.effect` 或异步 init 注册并确保销毁时移除。
   - 如果当前运行时没有这两个事件（旧版本），不得报错；归档时间能力降级为内存/未知，自动清理不得删除未知项。
   - 对于启动时已存在的 `archivedSessionIds`，不能补当前时间；保留为未知并记录一次日志/状态。
2. **构造调度器**：
   - 构造 `ArchiveTimeStore`、`CleanupSettingsStore`；
   - 将 `deleteSession` 回调传为 `(sessionId) => this.deleteOne(SessionId(sessionId))`；
   - 启动调度器（异步加载失败要 catch 并记录，不能使服务启动失败）；
   - 用 `ctx.effect(() => () => scheduler.stop())`（或当前 Cordis 支持等价的清理挂载方式）注册卸载清理；
   - 配置更新回调中调用 `scheduler.reschedule()`。
3. **与删除/恢复路径联动**：
   - `restore()` 成功返回前调用 `archiveTimes.forget(sessionId)`（失败仅 warn）；
   - `delete()` / `deleteWorkspace()` 中 `deleteOne()` 成功删除某会话后调用 `archiveTimes.forget(sessionId)`；
   - `deleteOne()` 自身不重复改变失败语义；只有确认删除成功的路径才 forget。
4. **新增 Remote 方法**（不修改现有六方法语义）：
   - `@Remote('getCleanupSettings')`：返回 `AutoCleanupSettingsView`；
   - `@Remote('updateCleanupSettings')`：接收 `AutoCleanupSettingsPatch` 或完整设置，校验后保存、调用 reschedule、返回最新 view；
   - 方法在持久化不可用时应返回 `persistent: false` 和明确 `capability` 字段，不抛出启动级错误；非法输入返回明确领域错误（如 `cleanup-settings-invalid`）或验证错误，但不得保存非法值。
   - 注意：新增 Remote 方法会产生 Typert 生成产物并改变 `check-typert-contract.mjs` 的 endpoint 数量断言；需在 Step 7 同步更新契约脚本/测试。

#### Reason

调度器和归档时间必须真正挂到 Host 生命周期中；配置修改必须生效；现有恢复/删除路径必须保持元数据一致，否则会产生“已恢复但仍有归档时间”或“已删除但残留记录”的脏数据。

#### Risk

- `ctx.on` 在服务构造期间是否已初始化取决于 Cordis Provider；当前 `ArchivedSessionsService` 通过 `new` 直接构造，测试 fake ctx 可能没有 `on`/`effect`。需要能力检测并在缺失时跳过，不能破坏现有 `tests/service.test.ts` 的 fake context。
- 新增 Remote 方法会影响 Typert 代码生成、`typert.host.js`、`typert.remote-client.d.ts`、契约脚本和 static 测试。必须连同 Step 7 一起完成，不能只加 Host 方法不改生成/校验。
- 迁移旧数据：已在归档集合中的存量会话没有归档时间，自动清理应跳过并提示，而不是补写时间导致误删。
- 调度器启动可能是异步的；`list()` 等在启动完成前被调用不能崩。

#### Verification

- 现有 `service.test.ts` 中所有 fake context 测试通过（必要时仅扩展 fake，不改变旧断言）。
- 新增测试：
  - 触发 `workspace/session-archived` 后 recorded；
  - 触发 `workspace/session-unarchiving` 后 forgotten；
  - restore/delete/deleteWorkspace 成功后 forgotten；
  - fake context 无 `on`/`effect` 时服务仍可构造；
  - `getCleanupSettings` / `updateCleanupSettings` 保存并触发 reschedule；
  - 非法配置不会覆盖旧配置。

---

### Step 5: Client Store 与 Remote 接线

#### Target

- 修改：`packages/dsh-plugin-archived-sessions/src/client/store.ts`
- 修改：`packages/dsh-plugin-archived-sessions/src/client/index.ts`
- 修改：`packages/dsh-plugin-archived-sessions/src/types.ts`

#### Current Behavior

- `ArchivedSessionsStore` 只处理列表/详情/恢复/删除/工作区删除。
- `ArchivedSessionsRemote` 接口只声明现有六个方法。
- `client/index.ts` 只把现有 remote 绑定给 store，不读取或保存清理设置。

#### Change

- 扩展 `ArchivedSessionsRemote`（可选方法或明确新增方法）：
  - `getCleanupSettings()`；
  - `updateCleanupSettings(settings)`；
  - 在 `client/index.ts` 中从 `mounted.archivedSessions` 绑定新方法。
- 在 `ArchivedSessionsStore` 增加状态字段（保持向后兼容的初始值）：
  - `cleanupSettings: AutoCleanupSettings | null`；
  - `cleanupSettingsStatus: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'`；
  - `cleanupSettingsError: string | null`；
  - `cleanupSettingsSaving: boolean`；
  - `cleanupSettingsPersistent: boolean`；
  - `nextCleanupAt: number | null`。
- 增加方法：
  - `loadCleanupSettings(): Promise<void>`：调用 Remote，失败时置 `error`/`unavailable`，不得抛出未处理异常；
  - `saveCleanupSettings(patch: AutoCleanupSettingsPatch): Promise<void>`：设置 saving，调用 Remote，成功后更新状态并刷新 `nextCleanupAt`，失败时保留旧配置并记录错误；
  - 可选：保存成功后若 `list` 数据已在页面上，不清空 items、不触发 loading。
- 在 `client/index.ts`：
  - 在页面初始化时（或 section 挂载时）调用 `store.loadCleanupSettings()`；
  - 若旧 Host 不提供新 Remote 方法（undefined），将状态标记为 `unavailable`，页面继续正常列表/恢复/删除；
  - 保持 `inject` 现有硬依赖不变，不因为新功能缺失阻止整个 section 挂载。

#### Reason

配置必须由浏览器设置页读写；保存必须经过 Host 才能持久化并通知 Host 调度器重排；配置读取失败不能影响既有归档管理页。

#### Risk

- 旧 Host 没有新 endpoint 时，客户端调用会 reject；必须用 `typeof` 检查和 try/catch 降级。
- `tests/store.test.ts` 的 `makeRemote` 与新初始 state 断言需要同步更新；初始默认值不能让现有列表测试因多余字段精确 deepEqual 失败。
- 不要在保存配置时触发全量 list refresh 导致页面闪回 loading。

#### Verification

- store 单测：加载成功、加载失败降级、保存成功更新配置与 `nextCleanupAt`、保存失败保留旧值并设置 error、旧 Remote 缺少方法时不抛异常。
- 现有 store 测试通过，不改变 list/restore/delete 语义。
- client-lifecycle 测试与静态测试通过。

---

### Step 6: 设置页 UI 与 locale

#### Target

- 修改：`packages/dsh-plugin-archived-sessions/src/client/ArchivedSessionsSection.tsx`
- 修改：`packages/dsh-plugin-archived-sessions/src/client/locales.ts`

#### Current Behavior

- 设置页顶部只有说明文字、搜索框、排序按钮和归档列表；没有任何自动清理控件。

#### Change

- 在顶部说明区下方、搜索工具栏上方新增“自动清理”区块（仅使用现有 primitives 和 inline style）：
  - `Switch` 控制启用/停用（`label` 使用本地化文案，保存中或不可持久化时禁用，或在保存时提交）；
  - 时间输入：`<Input type="time" value={draft.dailyTime} onChange={...} />`（或保持 `HH:mm` 字符串的文本输入；24 小时制）；
  - 天数选择：原生 `<select>`，选项 `1/3/7/14/30/60/120`，不引入新依赖；
  - 保存 `Button`：有变更时启用，保存中显示 loading 文案，保存后显示成功/失败提示；
  - 可选“下一次清理时间”展示：如果 `nextCleanupAt` 有值则格式化显示；无值/未启用显示未安排；
  - 不可持久化或旧 Host 不支持时显示降级提示，禁用保存并说明原因。
- 本地草稿 state 与 store 状态分离：
  - 加载配置后初始化 draft；
  - 保存成功以 store 返回值更新 draft；
  - 保存失败保留 draft 并显示错误，不覆盖用户输入；
  - 外部刷新同一配置时不丢失正在编辑的 draft（除非用户未修改）。
- 在 `locales.ts` 添加中英文 key：
  - `autoCleanup`、`autoCleanupEnabled`、`autoCleanupTime`、`autoCleanupDays`、`autoCleanupDaysValue`（如需要插值）、`autoCleanupSave`、`autoCleanupSaving`、`autoCleanupSaved`、`autoCleanupSaveFailed`、`autoCleanupNextRun`、`autoCleanupUnavailable`、`autoCleanupNotPersistent`、`autoCleanupInvalidTime` 等；保持 `zh` 为 key 源。
- 保持现有布局/间距/颜色变量风格和现有搜索/排序/分组/确认弹窗行为不变。

#### Reason

需求要求在插件设置页中设置时间和最晚可清理时间；完整状态反馈和不可用降级对不可逆清理操作非常重要。

#### Risk

- `ArchivedSessionsSection` 是 `useSyncExternalStore` 订阅组件，新增本地 draft 时不能导致每次 store 更新重置用户输入。
- 新增控件必须保持无障碍（`Switch` 的原生 `label`、时间输入 label、按钮文案），避免影响现有测试的文本匹配。
- 保存配置的 Remote 请求必须防重复点击（saving 状态禁用按钮）。

#### Verification

- 静态测试检查 UI 源包含自动清理控件标签/locale key、无 `setInterval`。
- 组件/store 行为测试：加载后显示当前配置、修改后保存调用正确参数、保存中禁用、失败保留 draft。
- 现有 UI 静态测试和 store 测试通过。

---

### Step 7: 更新 Typert 契约、构建配置与测试

#### Target

- 修改：`packages/dsh-plugin-archived-sessions/scripts/check-typert-contract.mjs`
- 修改：`packages/dsh-plugin-archived-sessions/tests/static.test.ts`
- 修改：`packages/dsh-plugin-archived-sessions/tests/service.test.ts`
- 修改：`packages/dsh-plugin-archived-sessions/tests/store.test.ts`
- 新增：`packages/dsh-plugin-archived-sessions/tests/auto-cleanup.test.ts`
- 新增：`packages/dsh-plugin-archived-sessions/tests/archive-time-store.test.ts`
- 修改：`packages/dsh-plugin-archived-sessions/package.json`（`test` 脚本加入新测试）
- 修改：`packages/dsh-plugin-archived-sessions/tsconfig.build.host.json`（加入新增 Host 源文件）
- 可能修改：`packages/dsh-plugin-archived-sessions/lib/typert.*` 与 `lib/types/**`（由 `npm run build` 重新生成；注意当前仓库 `lib/` 不在 git 跟踪中，构建后只保留生成产物在工作区）

#### Current Behavior

- `check-typert-contract.mjs` 硬编码 `REQUIRED_ENDPOINTS` 为当前 6 个 endpoint，并检查 `endpoints.length !== REQUIRED_ENDPOINTS.length`。
- `tests/static.test.ts` 同样硬编码现有 6 个 Remote endpoint 的断言。
- `package.json` 的 `test` 脚本显式列出测试文件；新增测试不会自动执行。
- `tsconfig.build.host.json` 使用显式 `files` 列表（当前 5 个文件）；新增 Host 文件必须加入。

#### Change

- 若按 Step 4 新增 `getCleanupSettings` / `updateCleanupSettings` Remote：
  - 在 `check-typert-contract.mjs` 的 `REQUIRED_ENDPOINTS` 加入这两个 endpoint；
  - 为 `RESULT_VALUES` / `DOMAIN_ERRORS` 增加对应返回夹具；
  - 更新测试中硬编码的 endpoint 数量和 static 断言；
  - 通过 `npm run build:host` / `npm run build` 重新生成 `lib/typert.host.js`、`lib/typert.remote-client.d.ts`、`lib/types/**`。
  - 如果生成契约有严格类型问题，按生成产物要求调整 `src/types.ts` 的 Wire 类型，不能手改生成文件。
- 在 `package.json` 的 `test` 脚本加入：
  - `tests/auto-cleanup.test.ts`
  - `tests/archive-time-store.test.ts`
- 在 `tests/static.test.ts` 增加守卫：
  - 插件源码不得包含 `setInterval(`；
  - 自动清理不得在 `session-log.ts` 之外新增 fs 删除调用（已有守卫覆盖）；
  - 调度器/配置持久化模块不得使用版本号字符串判断能力。
- 更新 `tests/service.test.ts` / `tests/store.test.ts` 兼容新增可选能力与状态字段。
- 更新 `tsconfig.build.host.json` `files` 列表加入新增 Host 源文件。

#### Reason

任何新增 Remote endpoint 或 Host 源文件都会在 Typert contract gate、静态测试和显式构建列表处失败；这些必须在同一次实现中同步，而不是留下失效的构建或测试。

#### Risk

- Typert 生成契约对 `src/types.ts` 的类型要求严格，新增请求/结果类型必须 JSON-safe 且与 `@Remote` 方法签名一致。
- `npm run build` 会先 `clean` 再生成产物；当前仓库没有跟踪 `lib/`，但工作区里已有生成产物，执行前需确认不会影响其他改动。
- `check-typert-contract.mjs` 的 DOMAIN_ERRORS 会要求错误对象包含 `message` 字段并拒绝缺少 `message` 的解析；新错误类型必须满足。

#### Verification

- `cd packages/dsh-plugin-archived-sessions && npm run typecheck` 通过。
- `npm test`：全部现有 + 新增测试通过。
- `npm run build`：Host/Client 构建及 `check:typert` 通过。
- 如存在 lint 命令则运行；否则说明未配置。

---

## 4. Changed Files Tracking

| File | Action | Reason |
| ---- | ------ | ------ |
| `packages/dsh-plugin-archived-sessions/src/host/archive-time-store.ts` | Add | 新增归档时间存储，支持可选 storage-domain 持久化与内存降级 |
| `packages/dsh-plugin-archived-sessions/src/host/cleanup-settings.ts` | Add | 新增自动清理配置模型、校验、可选持久化与变更订阅 |
| `packages/dsh-plugin-archived-sessions/src/host/auto-cleanup.ts` | Add | 新增单次 `setTimeout` 调度器、每日时间计算、候选筛选与失败隔离 |
| `packages/dsh-plugin-archived-sessions/src/index.ts` | Modify | 接入归档时间/配置存储、归档事件、调度器生命周期、恢复/删除后的 forget 和配置 Remote |
| `packages/dsh-plugin-archived-sessions/src/types.ts` | Modify | 新增自动清理配置、配置视图、错误与运行摘要 Wire 类型 |
| `packages/dsh-plugin-archived-sessions/src/client/store.ts` | Modify | 新增配置加载/保存状态与方法，适配旧 Host 缺失端点降级 |
| `packages/dsh-plugin-archived-sessions/src/client/index.ts` | Modify | 绑定可选 get/updateCleanupSettings Remote 并在页面启动时加载配置 |
| `packages/dsh-plugin-archived-sessions/src/client/ArchivedSessionsSection.tsx` | Modify | 设置页新增自动清理配置区、保存/错误/下次执行状态与降级提示 |
| `packages/dsh-plugin-archived-sessions/src/client/locales.ts` | Modify | 增加中英文自动清理文案 |
| `packages/dsh-plugin-archived-sessions/scripts/check-typert-contract.mjs` | Modify | 将 getCleanupSettings/updateCleanupSettings 纳入 Typert 契约门禁与夹具 |
| `packages/dsh-plugin-archived-sessions/tests/auto-cleanup.test.ts` | Add | 覆盖时间计算、阈值边界、调度生命周期、重排、失败隔离与无轮询 |
| `packages/dsh-plugin-archived-sessions/tests/archive-time-store.test.ts` | Add | 覆盖归档时间持久化、内存降级、幂等与写入失败处理 |
| `packages/dsh-plugin-archived-sessions/tests/service.test.ts` | Modify | 增加配置 Remote 读写/校验、归档事件记录与清理测试 |
| `packages/dsh-plugin-archived-sessions/tests/store.test.ts` | Modify | 增加配置加载/保存/失败降级测试 |
| `packages/dsh-plugin-archived-sessions/tests/static.test.ts` | Modify | 更新 endpoint 断言，增加无 `setInterval` 与自动清理复用守卫 |
| `packages/dsh-plugin-archived-sessions/package.json` | Modify | 将新增测试纳入 `test` 脚本 |
| `packages/dsh-plugin-archived-sessions/tsconfig.build.host.json` | Modify | 将新增 Host 源文件加入构建文件列表 |

---

## 5. Verification Checklist

### 主流程验证

- [ ] 设置页显示自动清理配置区：启用开关、每日时间、最晚可清理天数（1/3/7/14/30/60/120）。
- [ ] 默认值安全：首次启用前不会自动删除任何会话。
- [ ] 保存配置成功，UI 显示保存结果和下一次计划执行时间。
- [ ] 到配置的本地每日时间触发一次清理；仅归档时间早于阈值（`now - archivedAt >= maxAgeDays * 86400000`）的归档会话被删除。
- [ ] 清理成功后归档时间记录被移除，下一次单次 timer 被安排。
- [ ] 未达到阈值、live/running、未归档的会话不被删除。

### 关联流程验证

- [ ] `workspace/session-archived` 事件后归档时间被记录；`workspace/session-unarchiving` 后记录被清理。
- [ ] `restore()` 成功后归档时间被 forget。
- [ ] `delete()` / `deleteWorkspace()` 成功后归档时间被 forget。
- [ ] 移除工作区注册不删除归档会话，也不修改其归档时间记录。
- [ ] 现有搜索、排序、分组、展开、恢复、单条删除、清空工作区归档、移除工作区注册行为无回归。
- [ ] 配置更新触发调度器重排：旧 timer 被 clear，只有一个 pending timer。

### 边界情况验证

- [ ] `dailyTime` 为 `00:00`、`23:59`；当天已过/未过、跨午夜、跨月/跨年、DST 场景下 `nextRunAt` 正确且严格晚于当前时间。
- [ ] `maxAgeDays` 阈值：`now - archivedAt` 刚好等于阈值、少 1ms、多 1ms 的判定符合预期。
- [ ] 没有 `archivedAt` 记录的存量归档会话不进入候选。
- [ ] 运行中或 live 的会话被跳过并记录，不阻塞其他候选。
- [ ] 单条删除失败：其他候选继续处理，失败项不被 forget，批次摘要包含失败数量。
- [ ] 批次运行期间再次触发不会并行执行第二个批次。
- [ ] 禁用配置后不创建 timer；重新启用后重新安排。
- [ ] 插件卸载/重载后旧 timer 不再触发，重载后不重复安排。
- [ ] 无 `storageDomain` / 无配置持久化能力时插件仍可启动，列表/恢复/删除正常，UI 明示自动清理不可持久化/不可用。
- [ ] 非法时间、非法天数被拒绝，不覆盖已保存的合法配置。
- [ ] 部分字段更新不会重置未修改字段。
- [ ] 调度器在 `setTimeout` 超过最大延迟/系统时钟跳变时不会进入高频轮询。

### Test

- [ ] 运行 `cd packages/dsh-plugin-archived-sessions && npm test`。
- [ ] 新增 `auto-cleanup.test.ts`、`archive-time-store.test.ts` 全部通过。
- [ ] 现有 `restore-adapter.test.ts`、`service.test.ts`、`session-log-delete.test.ts`、`store.test.ts`、`static.test.ts`、`client-lifecycle.test.ts`、`typert-loader-contract.test.ts`、`real-0.3-runtime.test.ts` 全部通过。

### Build

- [ ] 运行 `cd packages/dsh-plugin-archived-sessions && npm run build`。
- [ ] Host/Client 编译、`tsdown` 打包、`check:typert` 全部通过。
- [ ] 检查生成产物包含新 Remote endpoint，且不存在旧 schema/schema 字段错误。

### Lint

- [ ] 若仓库配置了 lint 命令则运行；如未配置，在最终结果中明确说明未执行 lint。
- [ ] 新增代码无未使用导入/变量、无隐式 `any`、无未处理的 Promise rejection。

### Typecheck

- [ ] 运行 `cd packages/dsh-plugin-archived-sessions && npm run typecheck`。
- [ ] 确认 Host 与 Client 两侧类型检查均通过。

---

## 6. Correction Notes（相对上一版自检发现）

1. **文件落盘**：上一版计划只输出在对话中，`docs/superpowers/plans/2026-12-17-auto-cleanup-archived-sessions-implementation-plan.md` 不存在；本文件已写入项目实际 plan 目录并保留原文件名。
2. **持久化能力边界**：上一版把 `@deepseek-ai/dsh-storage-domain` 当作可直接使用的依赖，但当前插件包 `package.json` 并未声明该依赖、不保证可解析，且跨版本运行时可能没有 `storageDomain`；修正为运行时能力探测 + 内存降级，不新增未声明包依赖。
3. **归档时间来源**：上一版泛泛提出“在归档时记录”，未利用 DSH 已有事件；修正为使用 `workspace/session-archived` 和 `workspace/session-unarchiving` 事件，并可观测到 `ArchiveCompatibilityAdapter` 的既有恢复路径。
4. **Remote 契约门禁**：上一版提议新增配置 Remote，却未提到 `scripts/check-typert-contract.mjs` 对 endpoint 数量、名称、返回夹具和 DomainError 的硬断言；本版已将其列入 Step 4/7。
5. **跨版本安全**：上一版没有定义无持久化/无事件/无 settings 能力时的启动降级；本版明确要求所有新增能力可选探测，且 `ArchivedSessionsService` 在缺少这些能力时仍可构造并保持原有六个 Remote 行为。
6. **默认值安全**：自动清理默认必须关闭，避免升级后自动删除用户数据；默认值和合法性校验已写入 Step 2。
