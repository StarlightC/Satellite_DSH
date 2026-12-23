# Android 工具迁移对照审计（原版 Satellite → Satellite DSH）

本文件记录本轮迁移工具与原版 Android 工具面的逐项对照，供后续排期和独立 review 使用。
它只对照**已经存在的源码**，不把名称变化、宿主替代或架构差异自动算成缺失；没有运行真实
设备或 Gradle 的部分在原位标明“未验证”。

来源：

- 原版只读参照：`/Users/charlie/Workspace/Android/Satellite`（下称“原版”）。工具面以
  `packages/contracts/src/android.ts:14-62` 的 `AndroidOperationSchema` 为准，执行实现见
  `packages/android-runtime`、`packages/daemon`、`packages/opencode-android`。
- 本轮工作区：`/Users/charlie/Workspace/OpenSource/Satellite_DSH`（下称“DSH”）。Android 执行
  工具入口是 `src/android/lib/execution/tools.ts` 的 `registerAndroidExecutionTools`，原版
  项目知识/复用/技能工具在 `src/node/lib/`。

计数口径：DSH 当前注册 12 个 `satellite_*` 工具。下面逐项对照其中 11 个有原版对应面的迁移
工具；`satellite_parent_request`（`src/node/lib/parent-grant.ts:51`）是 DSH 委派回交机制，
原版没有同名或同职责工具，因此列在“非迁移工具”而不是缺失项。

## 1. 11 个迁移工具逐项对照

| # | DSH 工具 | 原版对应 | 当前状态 | 主要差异/影响 |
| --- | --- | --- | --- | --- |
| 1 | `satellite_android_project` | `environment.doctor`、`project.inspect`、`gradle.tasks`（原版 `android.ts:15-17`；执行见 `packages/daemon/src/android-executor.ts:107-156`） | 部分等价 | 有静态 `inspect` 与经批准的 `discover-build`；没有环境自检，也没有“列出 Gradle 任务”的能力。静态检查只给候选与诊断，不能替代原版完整的 project model。 |
| 2 | `satellite_android_build` | `android.build`、`test.run`、`android.deploy`（原版 `android.ts:18-19,48`；`executor.ts:548-620`） | 部分等价 | 只执行由观测确认的 `assemble<Variant>` 或 `test<Variant>UnitTest`，不接受任意 task/参数；没有 AAB、deploy、instrumentation 测试。 |
| 3 | `satellite_android_device` | `device.list`、`device.target.resolve/select`、`app.install/uninstall/clear-data/launch/force-stop/deep-link`、`ui.screenshot`（原版 `android.ts:20-37,43`） | 本轮部分修复 | 本轮补齐 `discover` 无 serial 选择、会话目标记忆和独立 `screenshot`；仍缺 uninstall/clear-data/force-stop/deep-link、list 的 leaseable/epoch 事实、显式 target select。 |
| 4 | `satellite_android_emulator` | `emulator.list/create/delete/start/stop/snapshot`（原版 `android.ts:26-31`；`packages/android-runtime/src/emulator.ts:20-40,183-190`） | 部分等价 | 已有 list/start/stop/delete/create；没有 snapshot，也没有 start 的 `port`/`headless` 参数。 |
| 5 | `satellite_android_journey` | `journey.run`、`ui.action`（selector tap/type/swipe/key）、`ui.rotate`（原版 `android.ts:42,44-47`；`application-service.ts:616-965`） | 部分等价 | 只有固定坐标的 tap/text/key/wait/assert/screenshot；没有 UI 树快照、selector 动作、swipe、rotate。见 §2.A。 |
| 6 | `satellite_android_capture` | `logcat.start/capture-window/query/stop`、`perfetto.start/mark/stop/analyze`、`memory.meminfo`、`heap.capture/analyze`、`memory.compare`、`performance.compare`、`ui.record.start/stop`（原版 `android.ts:38-41,49-61`） | 部分等价 | 只有有界 `logcat` dump、`record`、`perfetto` 单次 trace、`memory` meminfo；没有 logcat 会话、perfetto mark/analyze、heap、compare。见 §2.C/§2.D/§2.E。 |
| 7 | `satellite_reuse_query` | `satellite_reuse_catalog_query`（原版 `packages/opencode-android/src/plugin/composition.ts:197-240`） | 等价（有实现差异） | 读已有索引并返回有界候选，不扫描、不生成；DSH 的索引格式与上界由 `src/node/lib/reuse-tools.ts:77-103` 定义。 |
| 8 | `satellite_reuse_maintain` | `satellite_reuse_map_generate` + `satellite_reuse_map_update`（原版 `composition.ts:130-196`） | 部分等价 | 只有显式文件（1–100 个）的 initialize/rebuild/update；没有原版 `map_generate` 式的全项目扫描生成。见 §2.G。 |
| 9 | `satellite_skill_script_run` | `satellite_skill_script_run`（原版 `packages/opencode-android/src/plugin/skill-script.ts:38`） | 部分对应（参数与 runtime 差异） | 两者都要求宿主批准、bounded timeout/output，也都支持运行项目技能目录内的既有脚本路径；但原版路径入口（`skill-script.ts:114-193`）支持 `.js/.mjs/.py/.sh` 且参数按位置传入，DSH 路径入口的扩展白名单只接受 `.mjs/.py`（`src/node/lib/skill-scripts.ts:16`），`parameters` 按名称转成 `--name value`（数组按序重复 flag），不是位置参数 ABI（`skill-scripts.ts:209-225`；路径分支见 `skill-scripts.ts:325-331`）。DSH 没有新增原版不存在的 path-entry 能力，也没有补 `.js/.sh` 或位置参数。DSH 另有一个原版没有的固定内置入口 `figma-design-inspection` + `builtin:inspect-local-fig`（本包自带的本地 `.fig` 单页只读解析器，源码只从插件包资源锚点解析，参数为固定命名字段；`skill-scripts.ts:231-261`、`318-324`），不开放其他 bundled 脚本。 |
| 10 | `satellite_version_control` | 原版 Android 工具面无直接对应；原版靠 `operation.control` 与宿主 Git 流程 | 非原版直系迁移 | 本地 status/diff/log/stage/commit，写操作逐次宿主批准；没有 remote/push/publish。按“宿主替代/名字变化不算缺失”处理。 |
| 11 | `satellite_node` | 原版由 OpenCode 插件、agent 与 daemon 编排，无同名 MCP 工具 | 非原版直系迁移 | DSH 的六节点工作流入口；原版编排由 `packages/opencode-android` 与 managed packs 提供。不按缺失项计。 |

非迁移工具：`satellite_parent_request` 是 DSH 委派回交机制，原版没有对应工具，不计入 11 项。

## 2. 本轮核对到的主要缺口

每条都给出原版源码、DSH 当前实现、实际影响与状态。优先级是排期建议，不是用户决定：
**P1** 表示缺少后正常 Android 工作流明显断裂，**P2** 表示重要但可从别的路径绕开，
**P3** 表示增强。所有“未验证”都没有真机/Gradle 证据。

### A. UI 快照、selector、swipe、rotate（P1）

- 原版：`ui.snapshot`（`android.ts:42`）返回布局/截图证据；`ui.action` 的 selector 动作包含
  `tap`/`type`/`swipe`/`key`（`android.ts:976-1026`），执行在
  `packages/android-runtime/src/application-service.ts:616-965`；`ui.rotate` 在
  `application-service.ts:327-334`。
- DSH：`src/android/lib/execution/journey.ts` 只接受固定坐标 `tap`、`text`、`key`、`wait`、
  `assert-foreground`、`assert-ui-text`、`screenshot`；没有节点选择器或 swipe/rotate 步骤。
  本轮只把 screenshot 步骤抽成共享链（`src/android/lib/execution/screenshot.ts`）。
- 影响：无法按语义定位控件，无法做滑动/旋转场景；坐标点击在分辨率或布局变化后会失效。
- 状态：缺口；本轮未实现。验证：未跑真机。

### B. App 生命周期：uninstall / clear-data / force-stop / deep-link（P1）

- 原版：`application-command-provider.ts:127-200` 实现 uninstall/clearData/forceStop/deepLink；
  `application-service.ts:184-246` 为每个动作做 effect fence。
- DSH：`src/android/lib/execution/tools.ts` 的设备工具只有 install/launch/foreground/screenshot；
  `device.ts` 的请求词表同样没有这四个动作。
- 影响：无法清理应用数据、强制停止或验证 deep link；测试前置状态难以恢复。
- 状态：缺口；本轮未实现。验证：未跑真机。

### C. Instrumentation / macrobenchmark / baseline profile（P2）

- 原版：`test.run`（`packages/daemon/src/android-executor.ts:560`）执行 instrumentation；
  `macrobenchmark.run` 与 `baseline-profile.generate` 在 `executor.ts:814-817`，
  框架/任务校验在 `packages/android-runtime/src/performance-gradle.ts:80-260`。
- DSH：`satellite_android_build` 的 `test` 只映射 `<module>:test<Variant>UnitTest`
  （`src/android/lib/execution/tools.ts:1359-1536`），没有设备测试、macrobenchmark 或
  baseline profile 的生成/校验。
- 影响：性能回归与基准 profile 工作只能手工执行 Gradle，DSH 无法给出受控证据。
- 状态：缺口；本轮未实现。验证：未跑 Gradle/设备。

### D. Perfetto 分析、heap、compare（P1）

- 原版：`perfetto.start/mark/stop` 在 `packages/android-runtime/src/perfetto.ts:195-400`，
  `perfetto.analyze` 在 `packages/daemon/src/android-executor.ts:767`；
  heap 捕获/分析见 `packages/android-runtime/src/memory.ts:202-341,441-520`；
  before/after 对比见 `packages/android-runtime/src/performance-comparison.ts:69-136`。
- DSH：`capture` 的 `perfetto` 只做一次有界 trace（`src/android/lib/execution/capture.ts`），
  `memory` 只做 `dumpsys meminfo`；没有 mark、trace 分析、HPROF、heap 报告或 compare。
- 影响：只能拿到原始 trace/文本，无法在工具内完成归因或受控对比；分析需要人工另找工具。
- 状态：缺口；本轮未实现。验证：未采集真实 trace。

### E. logcat 会话（P2）

- 原版：`AndroidLogcatService.start/query/stop`（`packages/daemon/src/android-logcat.ts:66-190`）
  维护跨调用的会话、目标/系统流与 crash/ANR 分类。
- DSH：`capture` 的 `logcat` 是一次性 `logcat -d -t 2000` dump
  （`src/android/lib/execution/capture.ts:500-533`），没有会话 id、跨调用查询或停止。
- 影响：无法先复现再取日志，也无法在长流程中持续收集；一次性 dump 可能错过问题窗口。
- 状态：缺口；本轮未实现。验证：未跑真机。

### F. 构建面：任意 task、AAB、deploy、Gradle tasks、environment doctor（P1–P2）

- 原版：`gradle.tasks`（`android.ts:17`，`executor.ts:152-156`）、`environment.doctor`
  （`android.ts:15`，`executor.ts:107-138`）、`android.build` 的 `task`/`artifactKind`
  （`android.ts:303-330`）、`android.deploy`（`android.ts:19`）。
- DSH：`project` 只有静态 `inspect` 和受控 `discover-build`；`build` 只支持固定
  assemble/unit-test task（`src/android/lib/execution/tools.ts:1359-1536`），没有 AAB、
  deploy 或环境 doctor。
- 影响：非标准构建任务、AAB 发布链路、设备部署和安装前环境诊断都必须手工做；缺少 doctor
  时，配置问题只能等具体动作失败才暴露。
- 状态：缺口；本轮未实现。`gradle.tasks`/`environment.doctor` 与 AAB/deploy 分别排期，
  不应混为一个实现单元。验证：未跑 Gradle。

### G. reuse 全项目生成（P1）

- 原版：`satellite_reuse_map_generate` 扫描整个项目并生成索引
  （`composition.ts:130-157`）；`satellite_reuse_map_update` 只维护本 Agent 改动
  （`composition.ts:159-196`）。
- DSH：`satellite_reuse_maintain` 的 initialize/rebuild/update 都只接受显式文件
  （`src/node/lib/reuse-tools.ts:104-150`），没有全项目扫描入口。
- 影响：首次建立完整索引需要调用方逐个文件枚举；覆盖仍是局部的，不能当作全库盘点。
- 状态：缺口；本轮未实现。验证：未在 Android 工程上跑索引。

### H. 模拟器 snapshot / headless / port（P2）

- 原版：`emulator.snapshot`（`android.ts:31,656-666`）；start 支持 `port`/`headless`/`snapshot`
  （`packages/android-runtime/src/emulator.ts:20-40,183-190`）。
- DSH：`src/android/lib/execution/tools.ts` 的 `satellite_android_emulator` 只有
  list/start/stop/delete/create；`emulatorPath` 启动不暴露端口、headless 或快照。
- 影响：并行模拟器/固定端口/快照恢复场景无法由工具完成，只能依赖外部脚本。
- 状态：缺口；本轮未实现。验证：未启动模拟器。

### I. 跨进程设备租约（P1）

- 原版：`device.lease`/`wait`/`resume`（`android.ts:23-25`）与 `AndroidDeviceService`
  （`packages/android-runtime/src/device-service.ts:134-370`），配合 resource-arbiter 做跨进程
  排他；目标选择按 epoch 精确复用（`device-target-selection.ts:35-93`）。
- DSH：`createDeviceLock`（`src/android/lib/execution/device.ts:172-190`）只保证当前
  Android 执行实例内同一目标串行；没有跨进程/跨 Host 租约。本轮新增的会话目标记忆同样只在
  进程内、按 owner/session/adb endpoint 隔离。
- 影响：两个 Host 进程可同时操作同一设备；DSH 明确没有承诺这种排他。
- 状态：缺口；按用户已接受的范围保留。验证：未做多进程实测。

### J. device.list 的 leaseable/epoch 与显式 target select（P2）

- 原版：`device.list` 返回可租用性、epoch 与阻塞原因；`device.target.resolve/select` 区分
  session/physical/emulator 来源并支持显式 select（`device-target-selection.ts:35-93`，
  `device-registry.ts:117-131`）。
- DSH：`discover` 现在返回 attached 状态、完整身份候选、`unavailable` 原因与选择来源；会话目标记忆按
  owner/session/adb endpoint 隔离。没有 leaseable/capabilities/epoch 细节，也没有单独的
  `select` 工具（显式选择通过再次 `discover` 带 serial 完成）。
- 影响：多设备环境下的信息少于原版，但已能避免“默认第一台”；显式 serial 的 `discover`
  等同于原版手动选择，也会建立本会话目标，后续无 serial 调用优先复用它。
- 状态：部分等价；本轮修复了选择与会话复用，不是完整等价。验证：单元测试覆盖。

### K. IDE 索引、设计上下文、专用角色（待查）

- 原版还有 `satellite_indexed_project_query`（`packages/service-descriptors/src/descriptors.ts:96-104`）、
  `satellite_ui_design_context_prepare`（`descriptors.ts:199-213`）、
  `satellite_evidence_image_read`/`satellite_evidence_text_read`（`descriptors.ts:180-204`），
  以及 `packs/android-ui-fidelity` 等专用 agent 角色。
- DSH 当前没有这些工具；其中 Figma 设计上下文可能由宿主 Figma provider 提供，IDE 索引与
  专用角色取决于 DSH 平台能力。
- 状态：**待查**，本轮未把它们计为确定缺失，也没有实现。验证：无。

### L. 原版 operation/daemon 控制面（非缺口）

原版的 `operation.control`、`daemon.ping`、evidence access 与 journal/effect 协议是其宿主
进程模型的一部分。DSH 用 `satellite_node`、宿主批准和工具内结果映射替代，不按“原版有、
DSH 没有”自动计为迁移缺失；需要逐项比较时另行调查。

## 3. 本轮已经修复的设备/截图项（不是完整等价）

- `discover` 的 serial 变为可选：逐台探测在线设备的完整身份后，按“有效会话目标 → 唯一完整
  physical → 无 physical 时唯一完整 emulator”选择；多个同类完整候选返回 `TARGET_AMBIGUOUS` +
  candidates；身份不完整的在线设备进入 `enumeration.unavailable` 并保留原因；getprop 命令失败、
  `adb devices -l`/身份输出截断报告 `CAPABILITY_UNAVAILABLE`，不会伪装成“没有设备”。（`device.ts`
  `discoverDeviceTarget`、`tools.ts` 的 `createDeviceTool`。）
- 会话目标记忆按 owner/session/adb endpoint 隔离，只缓存身份、不缓存批准；每次动作前仍由
  `prepareObservedTarget` 重新探测并复核身份/策略/锁。（`device.ts:201-236`。）
- 设备工具新增 `screenshot`：可省略 observation 自动发现/选择；带 observation 时检查所有权、
  有效期与 serial 一致性，坏观测不会回退。截图只执行 `screencap` → `pull` → 工作区核对，
  不安装/启动应用；`output` 必须是不存在的新文件，失败与清理状态如实返回。
  （`src/android/lib/execution/screenshot.ts`、`tools.ts` 的 `runDeviceScreenshot`。）
- journey 的 screenshot 步骤改用同一共享链，现在会检查 `screencap`/`pull` 的非零退出，并把
  已存在的输出当作 `TARGET_CHANGED` 而不是覆盖旧产物。（`journey.ts:407-446`。）
- 设备探测、journey/采集命令与设备清理统一使用配置的 `serverEndpoint`；`capture`/`journey`
  的 `serverEndpoint` 经同一依赖对象传入。（`cleanup.ts`、`journey.ts`、`capture.ts`。）
- 无 observation 的截图（普通与委派）都只有一次批准，且批准覆盖“发现/选择目标 + 截图”：
  批准之前不运行任何 adb；拒绝、`never` 或批准不可用时零 adb。批准文案在没有显式 serial 时
  写明自动选择规则，有显式 serial 时只描述该目标、不声称自动选择；随后仍重新探测目标。
  （`tools.ts` 的 `describeScreenshotDiscoveryPlan` 与 screenshot 分支。）

## 4. 验证状态

- 本审计是源码对照：没有运行真实设备、模拟器、Gradle、Perfetto 或 heap 分析；没有运行 adb。
- 与本轮修改相关的单元测试覆盖见 `test/android-device.test.mjs`、`test/android-journey.test.mjs`、
  `test/android-capture.test.mjs`、`test/android-wiring.test.mjs`；真实 Loader/ToolRuntime 接线见
  `test/loader/satellite-loader.integration.mjs` 中新增的无 serial discover + screenshot 场景。
- 具体命令、通过/失败数与环境阻塞（嵌套 macOS sandbox 导致的原生沙箱用例）记录在本轮
  implementation 回报中；本文件不把环境阻塞写成工具缺陷，也不把单元测试当成真机验收。
- 未验证：所有“缺口”能否在 DSH 的批准/沙箱模型下按原样实现；Android 版本差异对 UI
  快照/selector 的影响；reuse 全项目扫描在大型工程上的预算；跨进程租约的宿主可行性。
