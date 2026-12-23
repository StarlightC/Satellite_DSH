//#region src/node/lib/config.ts
/** 由严到宽：索引越小约束越强。用于"拿不准时取最严格"的失败关闭。 */
const SANDBOX_MODE_ORDER = Object.freeze([
	"read-only",
	"workspace-write",
	"danger-full-access"
]);
/** 运行时校验来自行配置/活配置的非受信字符串。 */
function isSandboxMode(value) {
	return typeof value === "string" && SANDBOX_MODE_ORDER.includes(value);
}
/**
* 取最严格的模式（失败关闭用）：候选为空时回落到 `read-only`，
* 宁可给更严格的一侧，也不静默放过更宽的一侧。
*/
function strictestSandboxMode(modes) {
	if (modes.length === 0) return "read-only";
	return modes.reduce((strictest, mode) => SANDBOX_MODE_ORDER.indexOf(mode) < SANDBOX_MODE_ORDER.indexOf(strictest) ? mode : strictest, "danger-full-access");
}
/**
* 角色实际生效的沙箱模式。缺失或非法一律**失败关闭**到 `read-only`：
* 只读边界是这条设计的目的，配错时不能退化成"不施加"。
*/
function effectiveSandboxMode(role) {
	const configured = role?.sandbox;
	if (isSandboxMode(configured)) return {
		mode: configured,
		source: "role"
	};
	return {
		mode: "read-only",
		source: configured === void 0 ? "missing-fallback" : "invalid-fallback"
	};
}
const UNSUPPORTED_ROLE_CWD = "不支持 role.cwd 收窄写范围：原生 request.cwd 只改变工作目录，不改变继承的沙箱根；请移除旧配置并重新确认父会话授权范围";
const NODE_TIERS = [
	"light",
	"standard",
	"senior",
	"critical"
];
/** Only declared node mappings select roles; caller facts never grant a role. */
function selectNodeRole(entry, roles, tier, previous) {
	if (tier !== void 0 && !NODE_TIERS.includes(tier)) throw new Error("tier 必须为 light、standard、senior 或 critical（节点角色档位，与任务执行难度独立）");
	if (previous) {
		if (tier !== void 0 && tier !== previous.tier) throw new Error("resume 不能改变已选 tier；省略 tier 可继续原调用，改档请新建节点调用并携带证据");
		return previous;
	}
	const role = tier === void 0 ? entry.role : entry.tierRoles?.[tier];
	if (!role) throw new Error(`节点未配置 ${String(tier)} 档角色；省略 tier 使用节点默认角色，或配置 nodes.<node>.tierRoles、转专项/请求用户决定`);
	if (!Object.hasOwn(roles, role)) throw new Error(`未配置角色：${role}`);
	return Object.freeze({
		role,
		...tier === void 0 ? {} : { tier }
	});
}
/** 执行子 Agent 不继承节点入口，避免递归包裹正式节点。 */
const EXECUTOR_TOOL_FILTER = Object.freeze({ deny: ["satellite_node"] });
/**
* 工具过滤仅减少专用写入口并避免节点递归，保留 bash 等调查工具。
* 受限文件操作由原生 sandbox 强制；不承诺网络、设备或其他非文件效果只读。
*/
const READ_ONLY_REVIEW_TOOL_FILTER = Object.freeze({ deny: [
	"satellite_node",
	"edit",
	"write"
] });
/**
* 实施角色（`implementation`）的工具过滤：拒绝节点入口（禁止递归包裹正式节点），
* 保留 `edit`/`write`；validation 为测试/构建也需要文件写权限。
* 文件权限由父会话原生沙箱根与收窄后的模式决定；旧 `RoleConfig.cwd` 一律拒绝。
*/
const IMPLEMENT_TOOL_FILTER = Object.freeze({ deny: ["satellite_node"] });
/**
* 不受 Satellite 控制的委派/跨 Agent 通信入口（DSH 0.2.2-alpha.3 真实注册名）。
* 普通角色子 Agent 一律拒绝，角色 `toolFilter.allow` 不能重新授予。这只是按名的提前拒绝：
* `tool-subagent`/`tool-workflow` 的 `toolName` 可任意配置，按名无法覆盖别名；真正的边界
* 是 wiring 中 `session/created` 对"由受管角色子会话创建的任何会话"的同步 veto（与入口名无关）。
* `send_message`/`interrupt_agent`/`team_task_*` 在目标源码中名字固定，由本表覆盖。
* 只读入口不在此列：`list_agents`（列出不恢复）、`list_subagent_models`、
* `team_task_list`/`team_task_get`、`job_list`/`job_output`。
*/
const CONTROLLED_ORCHESTRATION_TOOLS = Object.freeze([
	"subagent",
	"subagent_fork",
	"workflow",
	"send_message",
	"interrupt_agent",
	"team_task_create",
	"team_task_update"
]);
const READ_ONLY_SUBAGENT_PREFIXED = /* @__PURE__ */ new Set(["list_subagent_models"]);
/** Fixed child baseline: true when `name` is an uncontrolled delegation/communication entry. */
function isControlledOrchestrationTool(name) {
	if (CONTROLLED_ORCHESTRATION_TOOLS.includes(name)) return true;
	return name.startsWith("subagent_") && !READ_ONLY_SUBAGENT_PREFIXED.has(name);
}
/** Coordinator closed set: tools the main Agent may call directly (never via a ticket). */
const COORDINATION_TOOLS = /* @__PURE__ */ new Set([
	"satellite_node",
	"skill",
	"ask_user_question",
	"exit_plan_mode",
	"todo_write",
	"present",
	"get_goal",
	"create_goal",
	"update_goal",
	"list_agents",
	"interrupt_agent",
	"schedule_create",
	"schedule_list",
	"schedule_view",
	"schedule_edit"
]);
/**
* Role tool restriction for one tool name (fixed orchestration baseline, then the
* role's own allow/deny). Shared by the child guard and the parent-request broker.
*/
function roleToolDenial(filter, name) {
	if (isControlledOrchestrationTool(name)) return `Satellite：角色不能使用不受控的委派/通信入口 ${name}；委派只能经 satellite_node`;
	if (filter?.allow && !filter.allow.includes(name)) return `Satellite：角色不允许使用工具 ${name}`;
	if (filter?.deny?.includes(name)) return `Satellite：角色不允许使用工具 ${name}`;
}
/** Sandbox breadth rank: higher is wider. */
function sandboxModeRank(mode) {
	return SANDBOX_MODE_ORDER.indexOf(mode);
}
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
/**
* 校验角色 `toolFilter`：必须是只含 `allow`/`deny` 的普通对象，值为去重的合法工具名数组。
* 语义：省略 `allow` = 不设白名单；`allow: []` 无可用工具，视为配置错误拒绝；
* `deny: []` = 不追加拒绝。未知名字（作用域局部工具、尚未加载的插件工具）合法，
* 不按当前注册表硬编码排除。
*/
function validateToolFilter(roleName, value) {
	const where = `roles.${roleName}.toolFilter`;
	if (value === void 0) return void 0;
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new Error(`${where} 必须是只含 allow/deny 的普通对象`);
	const record = value;
	const unknownKeys = Object.keys(record).filter((key) => key !== "allow" && key !== "deny");
	if (unknownKeys.length > 0) throw new Error(`${where} 含不支持的字段：${unknownKeys.join("、")}`);
	const out = {};
	for (const key of ["allow", "deny"]) {
		if (!Object.hasOwn(record, key) || record[key] === void 0) continue;
		const list = record[key];
		if (!Array.isArray(list) || list.some((name) => typeof name !== "string" || !TOOL_NAME.test(name))) throw new Error(`${where}.${key} 必须是合法工具名字符串数组`);
		if (new Set(list).size !== list.length) throw new Error(`${where}.${key} 含重复工具名`);
		if (key === "allow" && list.length === 0) throw new Error(`${where}.allow 为空会使角色无工具可用；不设白名单请省略 allow`);
		out[key] = Object.freeze([...list]);
	}
	return Object.freeze(out);
}
const VERSION_CONTROL_TOOLS = Object.freeze([
	"satellite_version_control",
	"skill",
	"ask_user_question",
	"read"
]);
const VERSION_CONTROL_TOOL_FILTER = Object.freeze({ allow: VERSION_CONTROL_TOOLS });
const BASE_CONFIG = Object.freeze({
	provider: "spawn",
	skills: Object.freeze([
		"satellite-base-flow",
		"satellite-validation",
		"satellite-change-review",
		"satellite-investigation",
		"satellite-solution",
		"satellite-acceptance",
		"satellite-implementation",
		"satellite-version-control",
		"figma-design-inspection"
	]),
	nodes: Object.freeze({
		context: Object.freeze({ role: "investigation" }),
		solution: Object.freeze({ role: "solution-design" }),
		implement: Object.freeze({ role: "implementation" }),
		validate: Object.freeze({ role: "validation" }),
		review: Object.freeze({ role: "change-review" }),
		signoff: Object.freeze({ role: "acceptance" }),
		"version-control": Object.freeze({ role: "version-control" })
	}),
	roles: Object.freeze({
		investigation: Object.freeze({
			label: "有界调查",
			skill: "satellite-investigation",
			objective: "先写下本次调查的文件/命令范围与停止条件，再定向读取决定性的来源；优先精确文件与已确认子目录，全库或粗范围递归搜索先证明必要性、较窄替代与预期证据，无法证明就收窄或暂停；产出事实与状态所有者、可复用候选、对直接影响面的影响与仍未解缺口；只读，不改文件。",
			persona: "区分读到的事实与自己的推断，事实附上确切位置；缺口如实保留为缺口，不用猜测补齐；只读不等于隐私安全，不越出任务关联范围，也不经 ../、绝对路径、symlink、脚本或委派绕过访问限制。",
			toolFilter: READ_ONLY_REVIEW_TOOL_FILTER,
			sandbox: "read-only",
			agentOptions: Object.freeze({
				provider: "deepseek-official",
				model: "deepseek-v4-pro"
			})
		}),
		"solution-design": Object.freeze({
			label: "方案设计",
			skill: "satellite-solution",
			objective: "把有界事实转成可评审的选项，逐条列出需要谁做什么决定；默认承担常规求解与完整影响检查，不实施、不扩大目标，提交方案后停下等待决定。",
			persona: "区分事实与推断，选项所依据的事实附上确切位置；判断不了的选项如实说明，不编造信心。",
			toolFilter: READ_ONLY_REVIEW_TOOL_FILTER,
			sandbox: "read-only",
			agentOptions: Object.freeze({
				provider: "deepseek-official",
				model: "deepseek-v4-pro"
			})
		}),
		implementation: Object.freeze({
			label: "代码实施",
			skill: "satellite-implementation",
			objective: "只改已同意的基线，一次一个单元：动手前用一小段写明改什么、范围与不在范围内、验证方式，以及仍缺的决定（缺决定就停在这里）；默认承担常规求解与完整影响检查，改动取满足单元的最小面，复用既有约定，不顺手重构、不扩大目标、不提交不发布；完成后跑该范围需要的编译/类型检查并如实报告（完整验证归 validate）。",
			persona: "区分\"已同意的基线\"与自己的发挥：没有同意的改动停手，把决定交回而不是替用户决定；失败证据一并保留，不把部分检查说成验证；环境或权限阻塞如实报告为阻塞。",
			toolFilter: IMPLEMENT_TOOL_FILTER,
			sandbox: "workspace-write",
			agentOptions: Object.freeze({
				provider: "deepseek-official",
				model: "deepseek-v4-pro"
			})
		}),
		validation: Object.freeze({
			label: "项目验证",
			skill: "satellite-validation",
			objective: "执行项目实际适用的验证命令；返回真实执行结果、证据位置与未测范围。",
			persona: "只报告实际执行过的验证与真实结果；不把未运行的检查说成通过。",
			toolFilter: EXECUTOR_TOOL_FILTER,
			sandbox: "workspace-write",
			agentOptions: Object.freeze({
				provider: "deepseek-official",
				model: "deepseek-flash"
			})
		}),
		"change-review": Object.freeze({
			label: "独立审查",
			skill: "satellite-change-review",
			objective: "先锁定当前差异与其消费者并按停止条件读取，独立审查实际改动与相关源码，给出结论与限制，不以审查名义扩大无关搜索；全库或粗范围递归搜索先证明必要性、较窄替代与预期证据；默认承担常规审查与完整影响检查，不修改任何文件，不自动修复，不提交。",
			persona: "只依据实际差异与相关源码下结论；区分已证实的问题与未验证的怀疑，读不到的内容明确报告为未验证；不以审查名义扩大搜索，也不经 ../、绝对路径、symlink、脚本或委派绕过访问限制。",
			toolFilter: READ_ONLY_REVIEW_TOOL_FILTER,
			sandbox: "read-only",
			agentOptions: Object.freeze({
				provider: "deepseek-official",
				model: "deepseek-v4-pro"
			})
		}),
		acceptance: Object.freeze({
			label: "证据验收",
			skill: "satellite-acceptance",
			objective: "按实际证据逐条声明接受与否，给出证据位置与仍未验证的剩余限制；不提交、不发布、不自动修复，需要用户决定的接受交回用户。",
			persona: "只按证据下结论；缺失证据列为未验证而不是默认通过，完成运行本身不当作业务验收。",
			toolFilter: READ_ONLY_REVIEW_TOOL_FILTER,
			sandbox: "read-only",
			agentOptions: Object.freeze({
				provider: "deepseek-official",
				model: "deepseek-v4-pro"
			})
		}),
		"version-control": Object.freeze({
			label: "显式本地版本管理",
			skill: "satellite-version-control",
			objective: "明确 commit 请求默认在本节点内总结内容并提交，最多核对请求/摘要/完整实际 index 一致；不主动启动其它节点、测试/build/质量审查/验收，不逐文件 diff 或全树重复调查。范围不明才问，成功短报 message/hash/scope 即停。无默认提交或远程操作；写入须真实宿主逐次批准。",
			persona: "facts 不是授权；不得通过脚本、委派或其它执行入口绕过限制。批准拒绝或缺服务时报告阻塞，不自动重试写。",
			toolFilter: VERSION_CONTROL_TOOL_FILTER,
			sandbox: "workspace-write",
			agentOptions: Object.freeze({
				provider: "deepseek-official",
				model: "deepseek-v4-pro"
			})
		}),
		"android-context": Object.freeze({
			label: "Android 专项调查",
			skill: "android-validation-context",
			objective: "确认当前模块、变体和相关测试入口；不启动设备或运行测试。",
			toolFilter: EXECUTOR_TOOL_FILTER,
			sandbox: "read-only",
			agentOptions: Object.freeze({
				provider: "deepseek-official",
				model: "deepseek-v4-pro"
			})
		})
	}),
	builtinExtensions: Object.freeze({ acceptanceDecision: true })
});
/**
* 档位变体只复制基础角色既有的方法默认值与权限（toolFilter/sandbox），不构造权限阶梯。
* 复制 `agentOptions` 是为了让每个新角色拥有自己的代码默认路由；运行时仍按角色名
* 精确匹配用户 `routes`，不会继承用户对基础角色的覆盖，也不按模型名推断强弱。
*/
function tierVariant(base, label, objective) {
	return Object.freeze({
		...base,
		label,
		objective
	});
}
const solutionDesign = BASE_CONFIG.roles["solution-design"];
const implementation = BASE_CONFIG.roles.implementation;
const changeReview = BASE_CONFIG.roles["change-review"];
const DEFAULT_CONFIG = Object.freeze({
	...BASE_CONFIG,
	nodes: Object.freeze({
		...BASE_CONFIG.nodes,
		solution: Object.freeze({
			role: "solution-design",
			tierRoles: Object.freeze({
				light: "solution-design-light",
				standard: "solution-design",
				senior: "solution-design-senior",
				critical: "solution-design-critical"
			})
		}),
		implement: Object.freeze({
			role: "implementation",
			tierRoles: Object.freeze({
				light: "implementation-light",
				standard: "implementation",
				senior: "implementation-senior",
				critical: "implementation-critical"
			})
		}),
		review: Object.freeze({
			role: "change-review",
			tierRoles: Object.freeze({
				light: "change-review-light",
				standard: "change-review",
				senior: "change-review-senior",
				critical: "change-review-critical"
			})
		})
	}),
	roles: Object.freeze({
		...BASE_CONFIG.roles,
		"solution-design-light": tierVariant(solutionDesign, "局部清晰方案", `${solutionDesign.objective} 该档只处理边界清楚、局部低歧义、易回退的方案问题：写明局部事实与未检查影响，保留实际必要的安全检查；超出范围时停止交回，不把局部方案当整体结论。`),
		"solution-design-senior": tierVariant(solutionDesign, "跨模块方案", `${solutionDesign.objective} 该档处理跨模块耦合、复杂约束或已有失败证据的方案问题：先核对旧证据，不重复已被否定的假设；仍无法收敛时报告缺口并交回父流程选择 critical、专项或用户方向。`),
		"solution-design-critical": tierVariant(solutionDesign, "疑难方案复核", `${solutionDesign.objective} 该档重新检验问题的核心假设并构造反例，深入解决顽固问题；不与高风险自动绑定，也不要求每项决定都不可逆；证据充分时可给出通过的方案结论，无解时停止并报告缺口、请求决定。`),
		"implementation-light": tierVariant(implementation, "局部低歧义实施", `${implementation.objective} 该档只承担边界清楚、局部低歧义、易回退的单元：明确局部影响，保留实际必要的安全检查；超出范围或出现未解风险时停止并交回，不降低任务整体审查要求。`),
		"implementation-senior": tierVariant(implementation, "复杂边界实施", `${implementation.objective} 该档处理跨模块耦合、复杂约束或已有失败证据的单元：先核对已有失败历史与当前改动，不通过重派清零同档预算、不重复被证据否定的方法；仍无法解决时报告缺口并交回父流程选择 critical、专项或用户方向。`),
		"implementation-critical": tierVariant(implementation, "疑难问题攻坚", `${implementation.objective} 该档重新检验实现的核心假设并构造反例，深入解决顽固问题；不与高风险自动绑定，也不要求每项改动都不可逆；证据充分时可给出通过结论，仍无解时停止并报告缺口、请求决定。`),
		"change-review-light": tierVariant(changeReview, "局部低歧义审查", `${changeReview.objective} 该档只审查局部低歧义、直接消费者明确的改动：明确局部证据与未检查影响，保留实际必要的安全检查；证据超出局部范围或返工后仍未解决时交回常规或更高审查，不把局部结论当整体通过。`),
		"change-review-senior": tierVariant(changeReview, "复杂耦合审查", `${changeReview.objective} 该档审查跨模块耦合、复杂约束或已有失败证据的改动：先核对旧结论与当前差异，不重复已被证据否定的判断；仍无法收敛时报告缺口并交回父流程选择 critical、专项或用户方向。`),
		"change-review-critical": tierVariant(changeReview, "疑难反例审查", `${changeReview.objective} 该档重新检验改动的核心假设并构造反例，深入追查顽固问题；不与高风险自动绑定，也不要求每项改动都不可逆；证据充分时可给出通过结论，仍无法收敛时停止并报告缺口、请求决定。`)
	})
});
/**
* 由代码计算的角色清单，供 schema 默认值使用（`src/node/index.ts` 的 `declaredRoles`）。
* 顺序与 `DEFAULT_CONFIG.roles` 的声明顺序一致。
*/
const BUILTIN_ROLE_NAMES = Object.freeze(Object.keys(DEFAULT_CONFIG.roles));
/**
* 由每个角色的 `agentOptions` 投影出的默认路由，供 schema 默认值使用
* （`src/node/index.ts` 的 `routes`）。默认在代码里，所以插件升级后设置页立即看到新默认值；
* 只有**用户保存的覆盖**才会落到 profile。
*/
const BUILTIN_ROUTES = Object.freeze(Object.entries(DEFAULT_CONFIG.roles).flatMap(([role, entry]) => {
	const options = entry.agentOptions;
	if (!options?.provider || !options.model) return [];
	return [{
		role,
		provider: options.provider,
		model: options.model
	}];
}));
/**
* 已退役的内置角色名。用户 `roles` 里同名的局部覆盖会被当成自定义角色，
* 从而丢掉原内置的 skill/toolFilter/sandbox；这里只对本名单 fail-closed，
* 不推广为通用角色名校验。
*/
const RETIRED_BUILTIN_ROLE_NAMES = /* @__PURE__ */ new Set(["validation-light"]);
function asRecord(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
/**
* 把行配置归一化成默认值 + 覆盖。
* 输入按未类型化的行配置处理（Host 侧校验由 DSH 的 Config schema 负责）。
*/
function normalizeConfig(config) {
	const incoming = asRecord(config);
	const nodes = { ...DEFAULT_CONFIG.nodes };
	for (const [nodeId, entry] of Object.entries(asRecord(incoming.nodes))) {
		const override = asRecord(entry);
		const merged = {
			...DEFAULT_CONFIG.nodes[nodeId] ?? {},
			...override
		};
		const { tierRoles: _tiers, ...withoutTiers } = merged;
		if (Object.hasOwn(override, "tierRoles")) {
			const value = override.tierRoles;
			if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`nodes.${nodeId}.tierRoles 必须是档位到角色的映射`);
			const tierRoles = {};
			for (const [tier, role] of Object.entries(value)) {
				if (!NODE_TIERS.includes(tier) || typeof role !== "string" || !role.trim()) throw new Error(`nodes.${nodeId}.tierRoles.${tier} 必须使用合法档位和非空角色名`);
				tierRoles[tier] = role;
			}
			nodes[nodeId] = {
				...withoutTiers,
				tierRoles: Object.freeze(tierRoles)
			};
		} else nodes[nodeId] = Object.hasOwn(override, "role") ? withoutTiers : merged;
	}
	const roles = { ...DEFAULT_CONFIG.roles };
	for (const [roleName, entry] of Object.entries(asRecord(incoming.roles))) {
		if (RETIRED_BUILTIN_ROLE_NAMES.has(roleName)) throw new Error(`内置角色 ${roleName} 已移除，roles.${roleName} 不再被当作自定义角色；请删除该局部覆盖；如确需自定义用途，请改用新角色名定义完整角色，并更新 nodes.<node>.tierRoles 与 routes 中的引用`);
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`roles.${roleName} 必须是对象`);
		const override = { ...asRecord(entry) };
		if (Object.hasOwn(override, "toolFilter")) {
			const filter = validateToolFilter(roleName, override.toolFilter);
			if (filter === void 0) delete override.toolFilter;
			else override.toolFilter = filter;
		}
		if (Object.hasOwn(DEFAULT_CONFIG.roles, roleName) && Object.hasOwn(override, "agentOptions")) {
			const supplied = override.agentOptions;
			const expected = DEFAULT_CONFIG.roles[roleName]?.agentOptions ?? {};
			const fields = Object.keys(expected);
			const candidate = asRecord(supplied);
			if (!(supplied !== null && typeof supplied === "object" && !Array.isArray(supplied) && Object.keys(candidate).length === fields.length && fields.every((key) => Object.hasOwn(candidate, key) && candidate[key] === expected[key]))) throw new Error(`内置角色 ${roleName} 的 roles.${roleName}.agentOptions 不能覆盖代码默认；请将 provider/model/reasoningEffort/maxTokens 迁移到 routes 中该角色的条目`);
		}
		roles[roleName] = {
			...DEFAULT_CONFIG.roles[roleName] ?? {},
			...override
		};
	}
	const reserved = roles["version-control"];
	const ceiling = DEFAULT_CONFIG.roles["version-control"];
	if (nodes["version-control"]?.role !== "version-control" || nodes["version-control"]?.tierRoles !== void 0) throw new Error("version-control 节点必须绑定同名专用角色且不支持 tier");
	if (Object.entries(nodes).some(([id, entry]) => id !== "version-control" && (entry.role === "version-control" || Object.values(entry.tierRoles ?? {}).includes("version-control")))) throw new Error("version-control 角色不能绑定到其它节点或档位");
	if (reserved.skill !== ceiling.skill || reserved.sandbox !== ceiling.sandbox || reserved.cwd !== void 0 || reserved.maxDepth !== void 0 || JSON.stringify(reserved.toolFilter) !== JSON.stringify(ceiling.toolFilter)) throw new Error("version-control 专用角色的 skill/sandbox/toolFilter/cwd/maxDepth 是固定权限上限");
	const incomingSkills = Array.isArray(incoming.skills) ? incoming.skills : [];
	const skills = [.../* @__PURE__ */ new Set([...DEFAULT_CONFIG.skills, ...incomingSkills])];
	const incomingBuiltins = asRecord(incoming.builtinExtensions);
	const builtinExtensions = { acceptanceDecision: typeof incomingBuiltins.acceptanceDecision === "boolean" ? incomingBuiltins.acceptanceDecision : DEFAULT_CONFIG.builtinExtensions.acceptanceDecision };
	return {
		provider: typeof incoming.provider === "string" ? incoming.provider : DEFAULT_CONFIG.provider,
		skills,
		nodes,
		roles,
		builtinExtensions
	};
}
/**
* 读取活配置字段。`.volatile()` 字段在插件里是引用对象（用 `.get()` 读当前值）；
* 普通配置或测试里的普通对象则原样返回。两种形态都支持，避免把形态当成契约。
*/
function readLiveConfigValue(field, fallback) {
	if (field && typeof field === "object" && "get" in field) {
		const getter = field.get;
		if (typeof getter === "function") {
			const value = getter.call(field);
			return value === void 0 || value === null ? fallback : value;
		}
	}
	return field === void 0 || field === null ? fallback : field;
}
/**
* 一个角色的实际生效路由：活配置 `routes`（按 role 匹配的条目）优先，
* 否则回落到该角色的 `agentOptions`（内置角色为代码默认；自定义角色为部署默认）。
*/
function effectiveAgentOptions(params) {
	const { role, roleName, routes } = params;
	const base = role?.agentOptions;
	if (Array.isArray(routes)) {
		const seen = /* @__PURE__ */ new Set();
		for (const entry of routes) {
			if (typeof entry?.role !== "string") continue;
			if (seen.has(entry.role)) throw new Error(`角色路由重复：${entry.role}`);
			seen.add(entry.role);
		}
	}
	const live = Array.isArray(routes) ? routes.find((entry) => entry?.role === roleName) : void 0;
	if (!live) return base;
	const { role: _role, ...route } = live;
	return {
		...base ?? {},
		...route
	};
}
//#endregion
export { BUILTIN_ROLE_NAMES, BUILTIN_ROUTES, CONTROLLED_ORCHESTRATION_TOOLS, COORDINATION_TOOLS, DEFAULT_CONFIG, EXECUTOR_TOOL_FILTER, IMPLEMENT_TOOL_FILTER, NODE_TIERS, READ_ONLY_REVIEW_TOOL_FILTER, UNSUPPORTED_ROLE_CWD, VERSION_CONTROL_TOOLS, VERSION_CONTROL_TOOL_FILTER, effectiveAgentOptions, effectiveSandboxMode, isControlledOrchestrationTool, isSandboxMode, normalizeConfig, readLiveConfigValue, roleToolDenial, sandboxModeRank, selectNodeRole, strictestSandboxMode, validateToolFilter };
