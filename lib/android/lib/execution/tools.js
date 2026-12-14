import { createHash, randomUUID } from "node:crypto";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { normalize, posix, win32 } from "node:path";
import { symbols } from "@deepseek-ai/cordis";
Object.freeze([
	"CAPABILITY_UNAVAILABLE",
	"INSTALL_FAILED",
	"TARGET_REQUIRED",
	"TARGET_AMBIGUOUS",
	"TARGET_CHANGED",
	"PATH_DENIED",
	"ARGUMENT_INVALID",
	"APPROVAL_REJECTED",
	"APPROVAL_UNAVAILABLE",
	"POLICY_CHANGED",
	"TIMEOUT",
	"CANCELLED",
	"CLEANUP_FAILED",
	"EFFECT_UNKNOWN"
]);
function outcome(status, action, extra = {}) {
	return Object.freeze({
		status,
		action,
		evidence: Object.freeze([...extra.evidence ?? []]),
		cleanup: extra.cleanup ?? "not-needed",
		...extra.error ? { error: Object.freeze({ ...extra.error }) } : {}
	});
}
const blocked = (action, code, message) => outcome("blocked", action, { error: {
	code,
	message
} });
const failed = (action, code, message) => outcome("failed", action, { error: {
	code,
	message
} });
const cancelled = (action, cleanup = "completed") => outcome("cancelled", action, { cleanup });
const effectUnknown = (action, code, message) => outcome("effect-unknown", action, {
	cleanup: "unknown",
	error: {
		code,
		message
	}
});
var ArgumentError = class extends Error {
	code = "ARGUMENT_INVALID";
	constructor(message) {
		super(message);
		this.name = "ArgumentError";
	}
};
/** 未知字段一律拒绝：模型传来的多余字段不能被静默忽略。 */
function rejectUnknownKeys(value, allowed, where = "arguments") {
	const extra = Object.keys(value).filter((key) => !allowed.includes(key));
	if (extra.length > 0) throw new ArgumentError(`${where}: unknown field(s): ${extra.join(", ")}`);
}
/** 有界字符串：非空、无控制字符、不超过上限。 */
function requireText(value, where, max = 2048) {
	if (typeof value !== "string") throw new ArgumentError(`${where} must be a string`);
	if (value.length === 0) throw new ArgumentError(`${where} must not be empty`);
	if (value.length > max) throw new ArgumentError(`${where} must be at most ${max} characters`);
	if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new ArgumentError(`${where} must not contain control characters`);
	return value;
}
function requireBoolean(value, where) {
	if (typeof value !== "boolean") throw new ArgumentError(`${where} must be a boolean`);
	return value;
}
function requireInteger(value, where, min, max) {
	if (typeof value !== "number" || !Number.isInteger(value)) throw new ArgumentError(`${where} must be an integer`);
	if (value < min || value > max) throw new ArgumentError(`${where} must be between ${min} and ${max}`);
	return value;
}
/** 项目内相对路径：不接受绝对路径、`.`/`..` 段、反斜杠或控制字符。 */
function requireRelativePath(value, where, max = 1024) {
	const text = requireText(value, where, max);
	if (text.startsWith("/") || /^[a-zA-Z]:/.test(text)) throw new ArgumentError(`${where} must be project-relative`);
	if (text.includes("\\")) throw new ArgumentError(`${where} must use forward slashes`);
	if (text.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) throw new ArgumentError(`${where} must not contain empty, "." or ".." segments`);
	return text;
}
function requireEnum(value, where, allowed) {
	if (typeof value !== "string" || !allowed.includes(value)) throw new ArgumentError(`${where} must be one of ${allowed.join("/")}`);
	return value;
}
/**
* 取本次调用真正使用的服务。
* 调用方 Agent 有作用域时只在该作用域取：缺服务就是不可用，不回落到注册根。
*/
function scopedServices(root, exec, names) {
	const scope = exec.agent?.ctx ?? root;
	const services = {};
	for (const name of names) {
		const value = typeof scope.get === "function" ? scope.get(name) : void 0;
		if (!value) return {
			ok: false,
			code: "CAPABILITY_UNAVAILABLE",
			message: `required service unavailable: ${name}`
		};
		services[name] = value;
	}
	return {
		ok: true,
		services
	};
}
const SANDBOX_MODES = Object.freeze([
	"read-only",
	"workspace-write",
	"danger-full-access"
]);
function isSandboxMode(value) {
	return typeof value === "string" && SANDBOX_MODES.includes(value);
}
/** 读当前有效沙箱策略；读不到或形状非法一律不可用，不猜默认值。 */
function resolvePolicy(policy, session) {
	let resolved;
	try {
		resolved = policy.resolve({ session });
	} catch {
		return;
	}
	if (!resolved || !isSandboxMode(resolved.mode)) return void 0;
	if (typeof resolved.workspaceRoot !== "string" || resolved.workspaceRoot.length === 0) return void 0;
	if (resolved.additionalWritableRoots !== void 0 && (!Array.isArray(resolved.additionalWritableRoots) || resolved.additionalWritableRoots.some((root) => typeof root !== "string" || root.length === 0))) return void 0;
	return {
		...resolved.additionalWritableRoots !== void 0 ? { additionalWritableRoots: [...new Set(resolved.additionalWritableRoots)].sort() } : {},
		mode: resolved.mode,
		workspaceRoot: resolved.workspaceRoot,
		...typeof resolved.sessionId === "string" ? { sessionId: resolved.sessionId } : {}
	};
}
/** 同一策略的身份比较：批准前后必须逐字段一致。 */
function policyKey(policy) {
	return JSON.stringify([
		policy.mode,
		policy.workspaceRoot,
		policy.sessionId ?? null,
		[...new Set((policy.additionalWritableRoots ?? []).map((root) => normalize(root)))].sort()
	]);
}
/** 清理阶段的硬上限：不允许用没有截止时间的清理挂住卸载。 */
const CLEANUP_TIMEOUT_MS = 3e4;
/** 只读取收集模式的前 N 字节，按原始字节截断而不是先解码再截断。 */
function collect(reader, maxBytes) {
	if (!reader) return {
		text: "",
		truncated: false
	};
	const read = reader.readFrom(0);
	const bytes = Buffer.from(read.text, "utf8");
	if (bytes.byteLength <= maxBytes) return {
		text: read.text,
		truncated: read.lossy
	};
	return {
		text: bytes.subarray(0, maxBytes).toString("utf8"),
		truncated: true
	};
}
/** 合并调用信号、期限与 owner 控制器；三者都由调用方拥有生命周期。 */
function linkSignals(parent, timeoutMs, owner) {
	const controller = new AbortController();
	let timeoutHit = false;
	const timer = setTimeout(() => {
		timeoutHit = true;
		controller.abort();
	}, timeoutMs);
	const onParent = () => controller.abort();
	const onOwner = () => controller.abort();
	parent.addEventListener("abort", onParent, { once: true });
	owner?.addEventListener("abort", onOwner, { once: true });
	if (parent.aborted || owner?.aborted) controller.abort();
	return {
		signal: controller.signal,
		timedOut: () => timeoutHit,
		aborted: () => parent.aborted || owner?.aborted === true,
		dispose: () => {
			clearTimeout(timer);
			parent.removeEventListener("abort", onParent);
			owner?.removeEventListener("abort", onOwner);
		}
	};
}
/**
* 执行一次有界命令。
* `sandbox`/`subprocess` 由调用方从其作用域取得，本函数不访问全局。
*/
async function runBounded(services, request, signal) {
	if (signal.aborted) return {
		ok: false,
		failure: { kind: "cancelled" }
	};
	if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1) return {
		ok: false,
		failure: {
			kind: "unavailable",
			message: "invalid timeout"
		}
	};
	if (!Number.isInteger(request.outputMaxBytes) || request.outputMaxBytes < 1) return {
		ok: false,
		failure: {
			kind: "unavailable",
			message: "invalid output limit"
		}
	};
	if (request.additionalWritableRoots !== void 0 && request.mode !== "workspace-write") return {
		ok: false,
		failure: {
			kind: "unavailable",
			message: "additionalWritableRoots require workspace-write"
		}
	};
	const unconfined = request.mode === "danger-full-access";
	let confined;
	try {
		confined = unconfined ? {
			argv: [request.executable, ...request.args],
			enforcement: "full",
			denialSignatures: []
		} : await services.sandbox.confine([request.executable, ...request.args], {
			mode: request.mode,
			workspaceRoot: request.workspaceRoot,
			...request.sessionId !== void 0 ? { sessionId: request.sessionId } : {},
			...request.additionalWritableRoots !== void 0 ? { additionalWritableRoots: [...request.additionalWritableRoots] } : {}
		}, signal);
	} catch (error) {
		return {
			ok: false,
			failure: {
				kind: "unavailable",
				message: error instanceof Error ? error.message : String(error)
			}
		};
	}
	signal.throwIfAborted();
	if (!confined || !Array.isArray(confined.argv) || confined.argv.length === 0) return {
		ok: false,
		failure: {
			kind: "unavailable",
			message: "sandbox confinement returned no argv"
		}
	};
	if (confined.enforcement !== "full") return {
		ok: false,
		failure: {
			kind: "unavailable",
			message: `sandbox confinement is ${confined.enforcement}, refusing to run`
		}
	};
	if (request.beforeSpawn) {
		await request.beforeSpawn(confined.argv);
		signal.throwIfAborted();
	}
	const linked = linkSignals(signal, request.timeoutMs, request.ownerSignal);
	let execution;
	let cleanup = "completed";
	try {
		try {
			execution = services.subprocess.spawn({
				argv: confined.argv,
				cwd: request.cwd,
				stdio: {
					stdin: request.stdin === void 0 ? "ignore" : { data: request.stdin },
					stdout: { maxBytes: request.outputMaxBytes },
					stderr: { maxBytes: request.outputMaxBytes }
				},
				graceMs: request.graceMs ?? 2e3,
				signal: linked.signal,
				...request.env !== void 0 ? { env: request.env } : {}
			});
		} catch (error) {
			return {
				ok: false,
				failure: {
					kind: "unavailable",
					message: error instanceof Error ? error.message : String(error)
				}
			};
		}
		let watchdog;
		const aborted = new Promise((resolve) => {
			const onAbort = () => {
				watchdog = setTimeout(() => resolve("aborted"), Math.min((request.graceMs ?? 2e3) + 250, 5e3));
			};
			if (linked.signal.aborted) onAbort();
			else linked.signal.addEventListener("abort", onAbort, { once: true });
		});
		let settled;
		let doneError;
		const raced = await Promise.race([execution.done.then((value) => ({
			kind: "settled",
			value
		})).catch((error) => ({
			kind: "failed",
			error
		})), aborted.then(() => ({ kind: "watchdog" }))]);
		if (raced.kind === "settled") settled = raced.value;
		else if (raced.kind === "failed") doneError = raced.error;
		const timedOut = linked.timedOut();
		const wasAborted = linked.aborted();
		if (settled === void 0) {
			cleanup = await terminate(execution);
			if (raced.kind === "failed") return {
				ok: true,
				result: {
					exitCode: null,
					signal: null,
					timedOut,
					aborted: wasAborted,
					stdout: {
						text: "",
						truncated: false
					},
					stderr: {
						text: "",
						truncated: false
					},
					enforcement: "full",
					cleanup,
					failureDetail: doneError instanceof Error ? doneError.message : String(doneError)
				}
			};
			return {
				ok: true,
				result: {
					exitCode: null,
					signal: null,
					timedOut: timedOut || !wasAborted,
					aborted: wasAborted,
					stdout: collect(execution.collected.stdout, request.outputMaxBytes),
					stderr: collect(execution.collected.stderr, request.outputMaxBytes),
					enforcement: "full",
					cleanup,
					failureDetail: "the provider did not report process exit after cancellation"
				}
			};
		}
		clearTimeout(watchdog);
		if (timedOut || wasAborted) cleanup = await terminate(execution);
		return {
			ok: true,
			result: {
				exitCode: settled.exitCode,
				signal: settled.signal,
				timedOut,
				aborted: wasAborted,
				stdout: collect(execution.collected.stdout, request.outputMaxBytes),
				stderr: collect(execution.collected.stderr, request.outputMaxBytes),
				enforcement: "full",
				cleanup,
				...unconfined ? { unconfined: true } : {}
			}
		};
	} finally {
		linked.dispose();
	}
}
/**
* 终止并等待退出；超过清理上限算清理失败。
*
* 必须自己带硬截止：`waitForExit` 是 provider 的承诺，不守承诺时
* 无限 await 会把插件卸载挂死。这里用 race 保证一定返回。
*/
async function terminateBounded(handle, timeoutMs = CLEANUP_TIMEOUT_MS) {
	const controller = new AbortController();
	let timer;
	const deadline = new Promise((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve("timeout");
		}, timeoutMs);
	});
	try {
		handle.terminate();
		const exited = Promise.resolve().then(() => handle.waitForExit(controller.signal)).then((value) => value ? "completed" : "failed").catch(() => "failed");
		const raced = await Promise.race([exited, deadline]);
		return raced === "timeout" ? "failed" : raced;
	} catch {
		return "failed";
	} finally {
		clearTimeout(timer);
	}
}
const terminate = (execution) => terminateBounded(execution);
const CLI_VERSION_POLICY = "stable-semver + validated-describe";
/** 观测有效期：过期必须重新发现，不能把旧模型套到新批准上。 */
const OBSERVATION_TTL_MS$1 = 300 * 1e3;
/** `android --version` 的事实格式：稳定 semver（可带 build metadata），不是版本白名单。 */
function parseAndroidCliVersion(output) {
	const text = output.trim();
	return /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.test(text) ? text : void 0;
}
/**
* 解析 Android CLI `describe` 的执行相关结构；无关扩展行可以保留。
*
* 报告是行式的：锚点行 + 缩进的 Task/Variant/APK 三级结构。
* 任何锚点缺失、重复、路径非绝对或形状不符都抛错——宁可不可用，不猜。
*/
function parseAndroidCliDescribe(stdout, canonicalProjectRoot, paths) {
	const lines = stdout.replaceAll("\r\n", "\n").split("\n");
	const expectedWrapper = paths.gradleWrapperPath(canonicalProjectRoot);
	if (!paths.isAbsoluteHostPath(expectedWrapper)) throw new TypeError("Gradle wrapper path must be absolute");
	const anchors = [
		`Target project directory: ${canonicalProjectRoot}`,
		`Project directory exists: ${canonicalProjectRoot}`,
		"Parsed tasks:",
		"gradlew completed successfully."
	];
	const errors = [
		"target does not match the requested project root",
		"did not confirm the requested project directory",
		"report is missing its task section",
		"did not complete Gradle description successfully"
	];
	const positions = anchors.map((anchor, index) => {
		const position = lines.indexOf(anchor);
		if (position < 0) throw new TypeError(`Android CLI ${errors[index]}`);
		const prefix = index < 2 ? anchor.slice(0, anchor.indexOf(":") + 1) : anchor;
		if (lines.filter((line) => line.startsWith(prefix)).length !== 1) throw new TypeError(`Android CLI reported duplicate or conflicting anchor: ${prefix}`);
		return position;
	});
	if (positions.some((position, index) => index > 0 && position <= positions[index - 1])) throw new TypeError("Android CLI report anchors are out of order");
	const modules = /* @__PURE__ */ new Map();
	let currentModule;
	let currentVariant;
	for (const [index, line] of lines.entries()) {
		const structural = /^\s*(?:Task|Variant|APK):/u.test(line);
		if (structural && (index <= positions[2] || index >= positions[3])) throw new TypeError("Android CLI task structure is outside its task section");
		const task = /^Task: (:[^:\s]+(?::[^:\s]+)*)$/u.exec(line);
		if (task !== null) {
			const path = task[1];
			if (modules.has(path)) throw new TypeError(`Android CLI reported duplicate module ${path}`);
			currentModule = {
				path,
				variants: /* @__PURE__ */ new Map()
			};
			modules.set(path, currentModule);
			currentVariant = void 0;
			continue;
		}
		const variant = /^ {4}Variant: ([A-Za-z][A-Za-z0-9_]*)$/u.exec(line);
		if (variant !== null) {
			if (currentModule === void 0) throw new TypeError("Android CLI reported a variant before its module");
			const name = variant[1];
			if (currentModule.variants.has(name)) throw new TypeError(`Android CLI reported duplicate variant ${currentModule.path}:${name}`);
			currentVariant = [];
			currentModule.variants.set(name, currentVariant);
			continue;
		}
		const apk = /^ {8}APK: (.+?)(?: \(Exists\))?$/u.exec(line);
		if (apk !== null) {
			if (currentVariant === void 0) throw new TypeError("Android CLI reported an APK before its variant");
			const path = apk[1];
			if (!paths.isAbsoluteHostPath(path)) throw new TypeError(`Android CLI reported a non-absolute APK path: ${path}`);
			currentVariant.push({
				kind: "apk",
				path
			});
			continue;
		}
		if (structural) throw new TypeError(`Android CLI reported malformed task structure: ${line}`);
	}
	if (modules.size === 0) throw new TypeError("Android CLI describe report declared no modules");
	for (const module of modules.values()) if (module.variants.size === 0) throw new TypeError(`Android CLI module has no variants: ${module.path}`);
	return {
		gradleWrapper: expectedWrapper,
		modules: [...modules.values()].map((module) => ({
			path: module.path,
			variants: [...module.variants.entries()].map(([name, artifacts]) => ({
				name,
				artifacts
			}))
		}))
	};
}
/** 观测只定位事实，不授予执行；id 不透明、按调用方隔离、有寿命。 */
function createObservationStore(now, randomId, ttlMs = OBSERVATION_TTL_MS$1) {
	const entries = /* @__PURE__ */ new Map();
	return {
		put(ownerId, facts, modelDigest) {
			const observation = Object.freeze({
				id: randomId(),
				ownerId,
				facts,
				expiresAt: now() + ttlMs,
				modelDigest
			});
			entries.set(observation.id, observation);
			return observation;
		},
		get(id) {
			const observation = entries.get(id);
			if (!observation) return {
				ok: false,
				code: "TARGET_REQUIRED",
				message: "unknown or expired build observation id"
			};
			if (observation.expiresAt <= now()) {
				entries.delete(id);
				return {
					ok: false,
					code: "TARGET_CHANGED",
					message: "build observation expired; discover again"
				};
			}
			return {
				ok: true,
				observation
			};
		},
		/** 只允许观测所有者消费；跨调用方/跨会话的 id 一律拒绝。 */
		getFor(id, ownerId) {
			const found = this.get(id);
			if (!found.ok) return found;
			if (found.observation.ownerId !== ownerId) return {
				ok: false,
				code: "TARGET_CHANGED",
				message: "build observation belongs to another caller"
			};
			return found;
		},
		size() {
			return entries.size;
		}
	};
}
/** 从项目根与文件系统能力构造静态线索；不执行任何进程。 */
async function inspectStaticProject(params) {
	const { projectRoot, fs, signal } = params;
	const rootPath = projectRoot;
	const leads = [];
	const missing = [];
	const diagnostics = [];
	const unreadable = /* @__PURE__ */ new Set();
	let truncated = false;
	const resolveIn = async (relative) => fs.resolve(relative, {
		cwd: rootPath,
		signal
	});
	const exists = async (relative) => {
		try {
			const target = await resolveIn(relative);
			return await fs.stat(target, signal) ? fs.processPath(target) : void 0;
		} catch (error) {
			if (signal.aborted || error instanceof Error && error.name === "AbortError") throw error;
			unreadable.add(relative);
			diagnostics.push(`Could not inspect ${relative}: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
	};
	for (const [kind, relative, detail] of [
		[
			"wrapper",
			"gradlew",
			"Gradle wrapper script; not executed by static inspection"
		],
		[
			"wrapper",
			"gradlew.bat",
			"Windows Gradle wrapper script; not executed by static inspection"
		],
		[
			"settings",
			"settings.gradle",
			"Gradle settings file (Groovy)"
		],
		[
			"settings",
			"settings.gradle.kts",
			"Gradle settings file (Kotlin DSL)"
		],
		[
			"build-file",
			"build.gradle",
			"root build file (Groovy)"
		],
		[
			"build-file",
			"build.gradle.kts",
			"root build file (Kotlin DSL)"
		]
	]) {
		const found = await exists(relative);
		if (found) leads.push({
			kind,
			path: found,
			detail
		});
	}
	if (!leads.some((lead) => lead.kind === "wrapper") && !unreadable.has("gradlew") && !unreadable.has("gradlew.bat")) missing.push("gradlew");
	let entries = [];
	try {
		entries = await fs.listDir(await resolveIn("."), signal);
	} catch (error) {
		if (signal.aborted || error instanceof Error && error.name === "AbortError") throw error;
		diagnostics.push(`Could not list candidate directories: ${error instanceof Error ? error.message : String(error)}`);
	}
	let inspected = 0;
	for (const entry of entries) {
		if (entry.type !== "directory") continue;
		if (entry.name.startsWith(".") || entry.name === "build" || entry.name === "node_modules") continue;
		if (inspected >= 50) {
			truncated = true;
			diagnostics.push(`Candidate-directory scan truncated after 50; remaining directories were not inspected`);
			break;
		}
		inspected += 1;
		for (const candidate of ["build.gradle", "build.gradle.kts"]) {
			const found = await exists(`${entry.name}/${candidate}`);
			if (!found) continue;
			leads.push({
				kind: "module-dir",
				path: found,
				detail: "directory contains a Gradle build file; module identity and tasks are NOT verified by static inspection"
			});
			break;
		}
	}
	if (!truncated && diagnostics.length === 0 && !leads.some((lead) => lead.kind === "module-dir")) missing.push("module build files");
	return Object.freeze({
		projectRoot: rootPath,
		leads: Object.freeze(leads),
		missing: Object.freeze(missing),
		truncated,
		diagnostics: Object.freeze(diagnostics),
		provenance: "static-text",
		verified: false
	});
}
Object.freeze({
	/** 最多读取的构建文件数。 */
	buildFiles: 50,
	/** 单个构建文件的最大字节数。 */
	buildFileBytes: 256 * 1024,
	/** settings 中 include 的模块数上限。 */
	includeModules: 50,
	/** 最多检查 Manifest 的根层目录数。 */
	candidateDirs: 50
});
/** 动态事实的摘要：批准前后逐字段比较用。 */
function digestDynamicFacts(sha256, facts) {
	return sha256(JSON.stringify({
		projectRoot: facts.projectRoot,
		gradleWrapper: facts.gradleWrapper,
		cliVersion: facts.cliVersion,
		modules: facts.modules
	}));
}
//#endregion
//#region src/android/lib/execution/device.ts
const DEVICE_TOOL = "satellite_android_device";
const OBSERVATION_TTL_MS = 300 * 1e3;
function deviceKind(serial) {
	return serial.startsWith("emulator-") ? "emulator" : "physical";
}
/** `adb devices -l` 的解析：只认真正有意义的行，其他如实忽略。 */
function parseAdbDevicesL(text) {
	const devices = [];
	for (const raw of text.replaceAll("\r\n", "\n").split("\n")) {
		const line = raw.trim();
		if (line.length === 0) continue;
		if (line.startsWith("List of devices attached")) continue;
		const [serial, state, ...rest] = line.split(/\s+/u);
		if (!serial || !state) continue;
		const extra = {};
		for (const entry of rest) {
			const index = entry.indexOf(":");
			if (index <= 0) continue;
			extra[entry.slice(0, index)] = entry.slice(index + 1);
		}
		devices.push({
			serial,
			state,
			...extra.transport_id ? { transportId: extra.transport_id } : {},
			...extra.product ? { product: extra.product } : {},
			...extra.model ? { model: extra.model } : {},
			...extra.device ? { device: extra.device } : {}
		});
	}
	return devices;
}
/** `adb shell getprop` 的 `[name]: [value]` 行解析。 */
function parseGetprop(text) {
	const props = {};
	for (const raw of text.replaceAll("\r\n", "\n").split("\n")) {
		const match = /^\[([^\]]+)\]: \[(.*)\]$/u.exec(raw.trim());
		if (match === null) continue;
		props[match[1]] = match[2];
	}
	return props;
}
function entryTransport(entry) {
	return entry.transportId ?? entry.serial;
}
function entryKey(entry) {
	return `${entry.serial}\u0000${entryTransport(entry)}`;
}
/**
* 按**本次探测结果**区分候选：只有完整身份算 eligible；在线但探测失败/身份
* 不完整的条目进入 unavailable 并保留原因，而不是按 `adb devices -l` 的在线
* 计数。未提供 probes 时只回退到"在线"视图（不用于自动选择）。
*/
function enumerateDevices(entries, probes) {
	const attached = entries.map((entry) => ({
		serial: entry.serial,
		state: entry.state,
		kind: deviceKind(entry.serial)
	}));
	const physical = [];
	const emulator = [];
	const unavailable = [];
	for (const entry of entries) {
		if (entry.state !== "device") continue;
		const kind = deviceKind(entry.serial);
		const probe = probes?.get(entryKey(entry));
		if (probes === void 0) {
			(kind === "physical" ? physical : emulator).push(entry.serial);
			continue;
		}
		if (probe === void 0) continue;
		if (probe.ok) (kind === "physical" ? physical : emulator).push(entry.serial);
		else unavailable.push({
			serial: entry.serial,
			kind,
			state: entry.state,
			reason: probe.reason
		});
	}
	return {
		attached,
		eligible: {
			physical,
			emulator
		},
		unavailable
	};
}
/** 身份摘要：固定字段顺序，含 server endpoint 与 transport，避免"serial 相同即同一台"。 */
function identityDigest(sha256, identity) {
	return sha256(JSON.stringify([
		identity.world,
		identity.adbPath,
		identity.serverEndpoint,
		identity.serial,
		identity.transportId,
		identity.state,
		identity.bootSerial ?? null,
		identity.buildFingerprint ?? null
	]));
}
/** 逐字段比较：serial 相同但 transport/属性变化视为不同实例。 */
function sameInstance(a, b) {
	if (a.serial !== b.serial) return {
		ok: false,
		reason: `serial changed: ${a.serial} → ${b.serial}`
	};
	if (a.transportId !== b.transportId) return {
		ok: false,
		reason: `transport changed: ${a.transportId} → ${b.transportId}`
	};
	if (a.serverEndpoint !== b.serverEndpoint) return {
		ok: false,
		reason: "adb server endpoint changed"
	};
	if ((a.bootSerial ?? "") !== (b.bootSerial ?? "")) return {
		ok: false,
		reason: "boot serial changed"
	};
	if ((a.buildFingerprint ?? "") !== (b.buildFingerprint ?? "")) return {
		ok: false,
		reason: "build fingerprint changed"
	};
	if (b.state !== "device") return {
		ok: false,
		reason: `device state is ${b.state}`
	};
	return { ok: true };
}
/** `dumpsys activity activities` 里的前台包名；解析不出来就是不知道，不猜。 */
function parseForegroundPackage$1(text) {
	for (const pattern of [
		/mResumedActivity: ActivityRecord\{[^}]*\bu\d+\s+([A-Za-z0-9_.]+)\//u,
		/topResumedActivity=ActivityRecord\{[^}]*\bu\d+\s+([A-Za-z0-9_.]+)\//u,
		/mFocusedApp=AppWindowToken\{[^}]*\s([A-Za-z0-9_.]+)\//u
	]) {
		const match = pattern.exec(text);
		if (match?.[1]) return match[1];
	}
}
/** 组件实例内的互斥：busy 立即拒绝，不排队。 */
function createDeviceLock() {
	const held = /* @__PURE__ */ new Set();
	return {
		tryAcquire(key) {
			if (held.has(key)) return false;
			held.add(key);
			return true;
		},
		release(key) {
			held.delete(key);
		},
		held(key) {
			return held.has(key);
		},
		size() {
			return held.size;
		}
	};
}
function lockKey(identity) {
	return [
		identity.world,
		identity.adbPath,
		identity.serverEndpoint,
		identity.serial
	].join("|");
}
/**
* 会话目标记忆：与原版一致，只按调用方会话 + adb world 记住一个目标。
* 记忆里缓存的是**身份**，不是批准；每次解析仍重新探测并在动作前复核。
* 不提供跨进程/跨 Host 共享，也不设全局默认设备。
*/
function createDeviceTargetMemory() {
	const selected = /* @__PURE__ */ new Map();
	return {
		remember(key, identity) {
			selected.set(key, identity);
		},
		recall(key) {
			return selected.get(key);
		},
		forget(key) {
			selected.delete(key);
		},
		size() {
			return selected.size;
		}
	};
}
/** 会话目标记忆的键：调用方 owner + session + adb world（world/adbPath/serverEndpoint）。 */
function targetSelectionKey(exec, world) {
	const session = exec.agent?.session;
	return JSON.stringify([
		exec.agent?.id ?? "unknown",
		session?.header?.id ?? "unknown",
		"host-shared-v1",
		world.adbPath,
		world.serverEndpoint ?? "default"
	]);
}
/**
* 审批复用键：根会话 + 宿主平台 + adb world + 动作类型 + 目标。
* 平台或 adb world 变化时旧键自然不再命中，等价于 grant 失效。
*/
function approvalGrantKey(params) {
	return JSON.stringify([
		params.rootSession,
		params.platformId,
		"host-shared-v1",
		params.world.adbPath,
		params.world.serverEndpoint ?? "default",
		params.actionType,
		params.target ?? ""
	]);
}
/**
* 会话审批 grant 表：按根会话分组，只保存 allowed-once 的结果。
* 与观测表同一模式：属于当前 Android 执行实例，卸载即失效，不做跨进程共享。
*/
function createSessionGrantStore() {
	const grants = /* @__PURE__ */ new Map();
	return {
		has(rootSession, key) {
			return grants.get(rootSession)?.has(key) ?? false;
		},
		add(rootSession, key) {
			const keys = grants.get(rootSession) ?? /* @__PURE__ */ new Set();
			keys.add(key);
			grants.set(rootSession, keys);
		},
		forget(rootSession, key) {
			const keys = grants.get(rootSession);
			if (!keys) return;
			keys.delete(key);
			if (keys.size === 0) grants.delete(rootSession);
		},
		/** 会话结束：该根会话及其子会话共享的 grant 全部失效。 */
		clearSession(rootSession) {
			grants.delete(rootSession);
		},
		clear() {
			grants.clear();
		},
		size() {
			let total = 0;
			for (const keys of grants.values()) total += keys.size;
			return total;
		}
	};
}
/**
* 根会话身份：沿 `header.parentSession` 回溯；能取到父 Session 时继续向上。
* 取不到父 Session 时仍以已知的父会话 id 作键（子代理共享根 grant 的最低保障）。
*/
function rootSessionOf(exec, sessions) {
	const own = exec.agent?.session;
	let id = typeof own?.header?.id === "string" ? own.header.id : exec.agent?.id ?? "unknown";
	let session = own;
	let parent = own?.header?.parentSession;
	const seen = /* @__PURE__ */ new Set([id]);
	for (let hop = 0; hop < 32 && typeof parent === "string" && parent.length > 0 && !seen.has(parent); hop += 1) {
		seen.add(parent);
		id = parent;
		const looked = sessions?.get?.(parent);
		session = looked;
		parent = looked?.header?.parentSession;
	}
	return {
		id,
		...session !== void 0 ? { session } : {}
	};
}
/** 观测表：与构建观测同一套语义（不透明 id、按调用方隔离、会过期）。 */
function createDeviceObservationStore(now, randomId, ttlMs = OBSERVATION_TTL_MS) {
	const entries = /* @__PURE__ */ new Map();
	const lookup = (id) => {
		const observation = entries.get(id);
		if (!observation) return {
			ok: false,
			code: "TARGET_REQUIRED",
			message: "unknown device observation id"
		};
		if (observation.expiresAt <= now()) {
			entries.delete(id);
			return {
				ok: false,
				code: "TARGET_CHANGED",
				message: "device observation expired; discover again"
			};
		}
		return {
			ok: true,
			observation
		};
	};
	return {
		put(ownerId, identity, digest) {
			const observation = Object.freeze({
				id: randomId(),
				ownerId,
				identity,
				observedAt: new Date(now()).toISOString(),
				expiresAt: now() + ttlMs,
				digest
			});
			entries.set(observation.id, observation);
			return observation;
		},
		get: lookup,
		getFor(id, ownerId) {
			const found = lookup(id);
			if (!found.ok) return found;
			if (found.observation.ownerId !== ownerId) return {
				ok: false,
				code: "TARGET_CHANGED",
				message: "device observation belongs to another caller"
			};
			return found;
		},
		size() {
			return entries.size;
		}
	};
}
/** 固定 adb 前缀：server endpoint 与目标选择都由已核对的观测提供。 */
function adbArgv(config, target) {
	const argv = [config.adbPath];
	if (config.serverEndpoint) argv.push("-L", config.serverEndpoint);
	if (target?.serial) argv.push("-s", target.serial);
	return argv;
}
function runFailure(action, run) {
	if (run.ok) return void 0;
	if (run.failure.kind === "cancelled") return cancelled(action, "not-needed");
	return blocked(action, "CAPABILITY_UNAVAILABLE", run.failure.message ?? "execution unavailable");
}
/** 执行一次 adb 调用；argv 由调用方给出，且只允许固定的子命令形状。 */
async function adbRun(deps, args, action, target) {
	const { services, binding, exec, config } = deps;
	const run = await runBounded(services, {
		executable: config.adbPath,
		args: [...adbArgv(config, target).slice(1), ...args],
		cwd: binding.root,
		mode: binding.mode,
		workspaceRoot: binding.workspaceRoot,
		...binding.sessionId !== void 0 ? { sessionId: binding.sessionId } : {},
		timeoutMs: config.operationTimeoutMs,
		outputMaxBytes: config.outputMaxBytes
	}, exec.signal);
	const failure = runFailure(action, run);
	if (failure) return {
		ok: false,
		outcome: failure
	};
	if (!run.ok) return {
		ok: false,
		outcome: blocked(action, "CAPABILITY_UNAVAILABLE", "execution unavailable")
	};
	const { result } = run;
	const output = {
		stdout: result.stdout.text,
		stderr: result.stderr.text,
		truncated: result.stdout.truncated || result.stderr.truncated,
		exitCode: result.exitCode,
		signal: result.signal
	};
	if (result.failureDetail !== void 0 || result.aborted || result.timedOut || result.signal !== null) return {
		ok: false,
		outcome: {
			...result.failureDetail !== void 0 || !result.aborted && !result.timedOut && result.signal !== null ? effectUnknown(action, "EFFECT_UNKNOWN", result.failureDetail ?? `adb terminated by ${result.signal}; effects are unconfirmed. No automatic retry.`) : result.aborted ? cancelled(action, result.cleanup === "completed" ? "completed" : "failed") : failed(action, "TIMEOUT", "adb did not finish before its deadline"),
			...output,
			cleanup: result.cleanup
		}
	};
	return {
		ok: true,
		text: output.stdout,
		...output
	};
}
/** 解析设备属性；`ro.boot.serialno`/`ro.serialno` 都没有时身份不可用。 */
function identityFromProbe(params) {
	const bootSerial = params.props["ro.boot.serialno"] || params.props["ro.serialno"];
	if (!bootSerial) return "device reported neither ro.boot.serialno nor ro.serialno";
	const state = [
		"device",
		"offline",
		"unauthorized"
	].includes(params.state) ? params.state : "unknown";
	return Object.freeze({
		world: "host-shared-v1",
		adbPath: params.adbPath,
		serverEndpoint: params.serverEndpoint,
		generation: params.generation,
		serial: params.serial,
		transportId: params.transportId ?? params.serial,
		state,
		bootSerial,
		...params.props["ro.build.fingerprint"] ? { buildFingerprint: params.props["ro.build.fingerprint"] } : {},
		...params.product ? { product: params.product } : {},
		...params.model ? { model: params.model } : {}
	});
}
function adbStderrTail(stderr) {
	const tail = stderr.trim().slice(-512);
	return tail.length > 0 ? `: ${tail}` : "";
}
/** adb 调用本身失败（非零退出）不能被当成“没有设备”。 */
function adbNonZero(action, run, what) {
	if (run.exitCode === 0) return void 0;
	return blocked(action, "CAPABILITY_UNAVAILABLE", `${what} exited with ${run.exitCode}${adbStderrTail(run.stderr)}`);
}
/** 探测一个已在 `adb devices -l` 里确认在线的条目；不替调用方挑设备。 */
async function probeDeviceEntry(deps, entry, generation) {
	if (entry.state !== "device") {
		const reason = `device ${entry.serial} is ${entry.state}`;
		return {
			ok: false,
			outcome: blocked("device.discover", "TARGET_REQUIRED", reason),
			reason,
			fatal: true
		};
	}
	const props = await adbRun(deps, ["shell", "getprop"], "device.discover", { serial: entry.serial });
	if (!props.ok) return {
		ok: false,
		outcome: props.outcome,
		reason: props.outcome.error?.message ?? "adb getprop failed",
		fatal: true
	};
	const propsFailure = adbNonZero("device.discover", props, `"adb -s ${entry.serial} shell getprop"`);
	if (propsFailure) return {
		ok: false,
		outcome: propsFailure,
		reason: propsFailure.error?.message ?? "adb getprop failed",
		fatal: true
	};
	if (props.truncated) {
		const reason = `"adb -s ${entry.serial} shell getprop" output was truncated; the device identity is unverified`;
		return {
			ok: false,
			outcome: blocked("device.discover", "CAPABILITY_UNAVAILABLE", reason),
			reason,
			fatal: true
		};
	}
	const identity = identityFromProbe({
		adbPath: deps.config.adbPath,
		serverEndpoint: deps.config.serverEndpoint ?? "default",
		generation,
		serial: entry.serial,
		...entry.transportId !== void 0 ? { transportId: entry.transportId } : {},
		state: entry.state,
		props: parseGetprop(props.text),
		...entry.product !== void 0 ? { product: entry.product } : {},
		...entry.model !== void 0 ? { model: entry.model } : {}
	});
	if (typeof identity === "string") return {
		ok: false,
		outcome: blocked("device.discover", "CAPABILITY_UNAVAILABLE", identity),
		reason: identity,
		fatal: false
	};
	return {
		ok: true,
		identity
	};
}
/**
* 观测一台明确指定的设备。
* `serial` 必须由调用方给出：本函数不会替调用方挑第一台设备。
*/
async function observeDevice(deps, serial, generation) {
	const list = await adbRun(deps, ["devices", "-l"], "device.discover");
	if (!list.ok) return {
		ok: false,
		outcome: list.outcome
	};
	const listFailure = adbNonZero("device.discover", list, "\"adb devices -l\"");
	if (listFailure) return {
		ok: false,
		outcome: listFailure
	};
	if (list.truncated) return {
		ok: false,
		outcome: blocked("device.discover", "CAPABILITY_UNAVAILABLE", "\"adb devices -l\" output was truncated; the device enumeration is incomplete")
	};
	const devices = parseAdbDevicesL(list.text);
	if (devices.length === 0) return {
		ok: false,
		outcome: blocked("device.discover", "TARGET_REQUIRED", "no devices are attached to this adb server")
	};
	const matches = devices.filter((entry) => entry.serial === serial);
	if (matches.length === 0) return {
		ok: false,
		outcome: blocked("device.discover", "TARGET_REQUIRED", `device is not attached: ${serial}`)
	};
	if (matches.length > 1) return {
		ok: false,
		outcome: blocked("device.discover", "TARGET_AMBIGUOUS", `adb reported ${matches.length} entries for ${serial}`)
	};
	const probe = await probeDeviceEntry(deps, matches[0], generation);
	if (!probe.ok) return {
		ok: false,
		outcome: probe.outcome
	};
	return {
		ok: true,
		identity: probe.identity
	};
}
/**
* 解析本次要操作的目标：显式 serial 保持原语义；否则逐台探测在线设备的完整身份，
* 再按原版的会话目标 → 唯一完整 physical → 无 physical 时唯一完整 emulator 选择。
* 多个同类有效候选、零候选或身份不完整都失败关闭，绝不退回“第一台设备”。
*/
async function discoverDeviceTarget(deps, memory, key, serial, generation) {
	const list = await adbRun(deps, ["devices", "-l"], "device.discover");
	if (!list.ok) return {
		ok: false,
		outcome: list.outcome
	};
	const listFailure = adbNonZero("device.discover", list, "\"adb devices -l\"");
	if (listFailure) return {
		ok: false,
		outcome: listFailure
	};
	if (list.truncated) return {
		ok: false,
		outcome: blocked("device.discover", "CAPABILITY_UNAVAILABLE", "\"adb devices -l\" output was truncated; the device enumeration is incomplete")
	};
	const entries = parseAdbDevicesL(list.text);
	const probes = /* @__PURE__ */ new Map();
	const fail = (value, extra = {}) => ({
		ok: false,
		outcome: {
			...value,
			enumeration: enumerateDevices(entries, probes.size > 0 ? probes : void 0),
			...extra.candidates !== void 0 ? { candidates: extra.candidates } : {}
		}
	});
	if (serial !== void 0) {
		if (entries.length === 0) return fail(blocked("device.discover", "TARGET_REQUIRED", "no devices are attached to this adb server"));
		const matches = entries.filter((entry) => entry.serial === serial);
		if (matches.length === 0) return fail(blocked("device.discover", "TARGET_REQUIRED", `device is not attached: ${serial}`));
		if (matches.length > 1) return fail(blocked("device.discover", "TARGET_AMBIGUOUS", `adb reported ${matches.length} entries for ${serial}`), { candidates: matches.map((entry) => `${entry.serial} (transport ${entryTransport(entry)})`) });
		const entry = matches[0];
		const probe = await probeDeviceEntry(deps, entry, generation);
		probes.set(entryKey(entry), probe);
		if (!probe.ok) return fail(probe.outcome);
		memory.remember(key, probe.identity);
		return {
			ok: true,
			selection: {
				identity: probe.identity,
				source: "explicit-serial",
				enumeration: enumerateDevices(entries, probes)
			}
		};
	}
	const online = entries.filter((entry) => entry.state === "device");
	for (const entry of online) {
		const probe = await probeDeviceEntry(deps, entry, generation);
		probes.set(entryKey(entry), probe);
		if (!probe.ok && probe.fatal) return fail(probe.outcome);
	}
	const enumeration = enumerateDevices(entries, probes);
	const valid = [];
	for (const entry of online) {
		const probe = probes.get(entryKey(entry));
		if (probe?.ok) valid.push({
			entry,
			identity: probe.identity
		});
	}
	const remembered = memory.recall(key);
	if (remembered !== void 0) {
		const entry = online.find((candidate) => candidate.serial === remembered.serial && entryTransport(candidate) === remembered.transportId);
		const probe = entry === void 0 ? void 0 : probes.get(entryKey(entry));
		if (probe?.ok && sameInstance(remembered, probe.identity).ok) return {
			ok: true,
			selection: {
				identity: probe.identity,
				source: "session",
				enumeration
			}
		};
		memory.forget(key);
	}
	const physical = valid.filter(({ entry }) => deviceKind(entry.serial) === "physical");
	const emulators = valid.filter(({ entry }) => deviceKind(entry.serial) === "emulator");
	const select = (candidate, source) => {
		memory.remember(key, candidate.identity);
		return {
			ok: true,
			selection: {
				identity: candidate.identity,
				source,
				enumeration
			}
		};
	};
	if (physical.length === 1) return select(physical[0], "physical-priority");
	if (physical.length > 1) return fail(blocked("device.discover", "TARGET_AMBIGUOUS", `multiple physical devices have a complete identity; choose an explicit serial: ${physical.map(({ entry }) => entry.serial).join(", ")}`), { candidates: physical.map(({ entry }) => entry.serial) });
	if (emulators.length === 1) return select(emulators[0], "single-emulator-priority");
	if (emulators.length > 1) return fail(blocked("device.discover", "TARGET_AMBIGUOUS", `multiple emulators have a complete identity; choose an explicit serial: ${emulators.map(({ entry }) => entry.serial).join(", ")}`), { candidates: emulators.map(({ entry }) => entry.serial) });
	if (entries.length === 0) return fail(blocked("device.discover", "TARGET_REQUIRED", "no devices are attached to this adb server"));
	if (online.length === 0) return fail(blocked("device.discover", "TARGET_REQUIRED", `no eligible device (state must be "device"); adb reports: ${entries.map((entry) => `${entry.serial} ${entry.state}`).join(", ")}`));
	const reasons = enumeration.unavailable.map((entry) => `${entry.serial} (${entry.kind}, ${entry.state}): ${entry.reason}`).join("; ");
	return fail(blocked("device.discover", "CAPABILITY_UNAVAILABLE", `no device with a complete identity is available${reasons.length > 0 ? `: ${reasons}` : ""}`));
}
/** 变更动作之前的立即复核：任何字段变化都要求新的观测与批准。 */
async function verifyDevice(deps, expected) {
	const probe = await observeDevice(deps, expected.serial, expected.generation);
	if (!probe.ok) return {
		ok: false,
		reason: probe.outcome.error?.message ?? "device re-probe failed"
	};
	return sameInstance(expected, probe.identity);
}
function parseDeviceRequest(args) {
	rejectUnknownKeys(args, [
		"action",
		"serial",
		"observationId",
		"artifact",
		"applicationId",
		"output"
	]);
	const action = requireEnum(args.action, "action", [
		"discover",
		"install",
		"launch",
		"foreground",
		"screenshot"
	]);
	const serial = args.serial === void 0 ? void 0 : requireText(args.serial, "serial", 128);
	if (action === "discover") {
		if (args.observationId !== void 0 || args.artifact !== void 0 || args.applicationId !== void 0 || args.output !== void 0) throw new ArgumentError("discover does not take observationId, artifact, applicationId or output");
		return serial === void 0 ? { action } : {
			action,
			serial
		};
	}
	if (action === "screenshot") {
		if (args.artifact !== void 0 || args.applicationId !== void 0) throw new ArgumentError("screenshot does not take artifact or applicationId; it captures the current screen only");
		const output = requireRelativePath(args.output, "output");
		const observationId = args.observationId === void 0 ? void 0 : requireText(args.observationId, "observationId", 128);
		return {
			action,
			output,
			...serial !== void 0 ? { serial } : {},
			...observationId !== void 0 ? { observationId } : {}
		};
	}
	const explicitSerial = requireText(args.serial, "serial", 128);
	const observationId = requireText(args.observationId, "observationId", 128);
	if (args.output !== void 0) throw new ArgumentError(`output is only valid for screenshot, not for ${action}`);
	if (action === "install") return {
		action,
		serial: explicitSerial,
		observationId,
		artifact: requireArtifactPath(requireText(args.artifact, "artifact", 1024))
	};
	const applicationId = requireText(args.applicationId, "applicationId", 255);
	if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/u.test(applicationId)) throw new ArgumentError("applicationId must be a reverse-DNS package name");
	return {
		action,
		serial: explicitSerial,
		observationId,
		applicationId
	};
}
/** 产物只接受工作区内的相对路径；绝对路径与上跳一律拒绝。 */
function requireArtifactPath(value) {
	if (value.startsWith("/") || value.includes("\\")) throw new ArgumentError("artifact must be a workspace-relative path");
	if (value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) throw new ArgumentError("artifact must not contain empty, \".\" or \"..\" segments");
	return value;
}
/** 所有动作（含 discover）都需要真实批准；这段文字只描述将要发生的影响。 */
function describeDevicePlan(request, identity) {
	const target = identity?.serial ?? request.serial ?? "the selected device";
	switch (request.action) {
		case "discover": return request.serial === void 0 ? "Run \"adb devices -l\" and probe each online device with \"adb -s <serial> shell getprop\" to establish its identity, then select the session target, the only online physical device with a complete identity, or the only online emulator with a complete identity. This may start the adb server on this host. No device data is modified." : "Run \"adb devices -l\" and \"adb -s <serial> shell getprop\" to observe the explicitly requested device. This may start the adb server on this host. No device data is modified.";
		case "install": return `Install ${request.artifact} on ${target} with "adb -s <serial> install -r <artifact>". It replaces the installed app with the same application id and writes the APK to the device.`;
		case "launch": return `Launch ${request.applicationId} on ${target} with a launcher-category monkey start. It changes the device's foreground application.`;
		case "foreground": return `Read the current foreground activity on ${target} with "dumpsys activity activities". Read-only on the device.`;
		case "screenshot": return `Capture one PNG screenshot of ${target} with "adb -s <serial> shell screencap -p <device temp file>", pull it into the workspace at ${request.output}, and delete the device copy afterwards. The target is re-verified before capture. No app is installed, launched or stopped.`;
	}
}
/**
* 目标绑定与互斥的统一前置（§5.1/§5.3）。
*
* 任何会在设备上产生效果的动作——安装、启动、UI 旅程、录屏/采集——
* 都必须走这里：策略重读 → 观测所有权 → 进程内互斥 → 批准后设备复核。
* 只接受裸 serial 就直接执行会绕过批准后的目标复核，因此不提供这种入口。
*/
async function prepareObservedTarget(deps, lock, observations, request, observedPolicy) {
	const action = request.action;
	if (request.observationId === void 0) return {
		ok: false,
		outcome: blocked(action, "TARGET_REQUIRED", "a device observation id is required for any action that touches the device; run discover first")
	};
	const found = observations.getFor(request.observationId, deps.exec.agent?.id ?? "unknown");
	if (!found.ok) return {
		ok: false,
		outcome: blocked(action, found.code, found.message)
	};
	const identity = found.observation.identity;
	if (request.serial !== void 0 && request.serial !== identity.serial) return {
		ok: false,
		outcome: blocked(action, "TARGET_CHANGED", "request serial does not match the observation")
	};
	const after = resolvePolicy(deps.services.sandboxPolicy, deps.exec.agent?.session);
	if (!after || policyKey(after) !== policyKey(observedPolicy)) return {
		ok: false,
		outcome: blocked(action, "POLICY_CHANGED", "session policy changed after approval; retry required")
	};
	const key = lockKey(identity);
	if (!lock.tryAcquire(key)) return {
		ok: false,
		outcome: blocked(action, "TARGET_CHANGED", `another operation is already using ${identity.serial}`)
	};
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		lock.release(key);
	};
	const check = await verifyDevice(deps, identity);
	if (!check.ok) {
		release();
		return {
			ok: false,
			outcome: blocked(action, "TARGET_CHANGED", `device changed before execution: ${check.reason}`)
		};
	}
	return {
		ok: true,
		identity,
		release
	};
}
//#endregion
//#region src/android/lib/execution/emulator.ts
/**
* Android 模拟器：明确 AVD 的有界生命周期与**会话所有权**。
*
* 只有 `start` 会保留一个长寿命进程，并且必须完成一次原子的所有权转移：
* 转移前资源属于本次调用（失败/取消都要在本调用内终止并等待）；
* 转移后资源属于当前 Agent 作用域，直到显式 stop、owner 退出或组件卸载。
*
* 与规格一致的边界：
* - 不使用 AVD 名称当作运行实例身份，也不按名称接管别人的进程；
* - 首版不提供跨 Host 重启恢复，也不承诺宿主崩溃后的清理；
* - `stop` 的 owned 分支只认本组件发过的不透明 id；external 分支必须重新观测并单独批准。
*/
const EMULATOR_TOOL = "satellite_android_emulator";
const AVD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
function parseEmulatorRequest(args) {
	rejectUnknownKeys(args, [
		"action",
		"avd",
		"ownedResourceId",
		"serial",
		"installedSystemImage",
		"deviceProfile",
		"startupTimeoutMs"
	]);
	const action = requireEnum(args.action, "action", [
		"list",
		"start",
		"stop",
		"delete",
		"create"
	]);
	const startupTimeoutMs = args.startupTimeoutMs === void 0 ? void 0 : requireInteger(args.startupTimeoutMs, "startupTimeoutMs", 1e4, 1800 * 1e3);
	if (action === "list") {
		if (args.avd !== void 0 || args.ownedResourceId !== void 0 || args.serial !== void 0 || args.installedSystemImage !== void 0 || args.deviceProfile !== void 0 || startupTimeoutMs !== void 0) throw new ArgumentError("list takes no other arguments");
		return { action };
	}
	if (action === "stop") {
		const ownedResourceId = args.ownedResourceId === void 0 ? void 0 : requireText(args.ownedResourceId, "ownedResourceId", 128);
		const serial = args.serial === void 0 ? void 0 : requireText(args.serial, "serial", 128);
		if (ownedResourceId === void 0 === (serial === void 0)) throw new ArgumentError("stop requires exactly one of ownedResourceId or serial");
		if (args.avd !== void 0 || args.installedSystemImage !== void 0 || args.deviceProfile !== void 0) throw new ArgumentError("stop takes neither avd nor system image");
		return {
			action,
			...ownedResourceId ? { ownedResourceId } : {},
			...serial ? { serial } : {}
		};
	}
	if (action === "create") {
		const avd = requireAvd(args.avd);
		const installedSystemImage = requireText(args.installedSystemImage, "installedSystemImage", 255);
		const deviceProfile = requireText(args.deviceProfile, "deviceProfile", 128);
		if (!/^[A-Za-z0-9._;+-]+$/u.test(installedSystemImage)) throw new ArgumentError("installedSystemImage must be an already installed SDK package id");
		return {
			action,
			avd,
			installedSystemImage,
			deviceProfile
		};
	}
	const avd = requireAvd(args.avd);
	if (args.ownedResourceId !== void 0 || args.serial !== void 0 || args.installedSystemImage !== void 0 || args.deviceProfile !== void 0) throw new ArgumentError(`${action} takes only avd`);
	return {
		action,
		avd,
		...startupTimeoutMs !== void 0 ? { startupTimeoutMs } : {}
	};
}
function requireAvd(value) {
	const avd = requireText(value, "avd", 64);
	if (!AVD_NAME.test(avd)) throw new ArgumentError("avd must be a plain AVD name");
	return avd;
}
/** `emulator -list-avds` 的解析：只保留合法名称，重复项视为歧义。 */
function parseAvdList(text) {
	const names = [];
	for (const raw of text.replaceAll("\r\n", "\n").split("\n")) {
		const line = raw.trim();
		if (line.length === 0) continue;
		if (/^(INFO|WARNING|ERROR)\b/u.test(line)) continue;
		if (!AVD_NAME.test(line)) continue;
		if (!names.includes(line)) names.push(line);
	}
	return names;
}
/** `adb devices` 里新出现的 emulator serial。 */
function newEmulatorSerial(before, after) {
	const fresh = after.filter((serial) => serial.startsWith("emulator-") && !before.includes(serial));
	return fresh.length === 1 ? fresh[0] : void 0;
}
function adbSerials(text) {
	const serials = [];
	for (const raw of text.replaceAll("\r\n", "\n").split("\n")) {
		const line = raw.trim();
		if (line.length === 0 || line.startsWith("List of devices attached")) continue;
		const [serial, state] = line.split(/\s+/u);
		if (!serial || !state) continue;
		if (!serials.includes(serial)) serials.push(serial);
	}
	return serials;
}
/**
* 会话拥有的资源表。
* `close` 是幂等的：并发 stop、owner 退出与组件卸载共享同一个 memoized promise，
* 不依赖"第二个 disposer 会等第一个"这种假设。
*/
function createOwnedResources(cleanupTimeoutMs = 3e4) {
	const entries = /* @__PURE__ */ new Map();
	const closing = /* @__PURE__ */ new Map();
	let accepting = true;
	const close = (id) => {
		const existing = closing.get(id);
		if (existing) return existing;
		const resource = entries.get(id);
		if (!resource) return Promise.resolve("completed");
		const promise = (async () => {
			resource.ownerController.abort();
			const result = await terminateBounded(resource.handle, cleanupTimeoutMs);
			if (result === "completed") entries.delete(id);
			closing.delete(id);
			return result;
		})();
		closing.set(id, promise);
		resource.closePromise = promise;
		return promise;
	};
	return {
		adopt(resource) {
			if (!accepting) throw new Error("owned resources are closing; refusing to adopt");
			if (entries.has(resource.id)) throw new Error(`owned resource id already exists: ${resource.id}`);
			entries.set(resource.id, resource);
		},
		get(id, ownerId) {
			const resource = entries.get(id);
			if (!resource) return void 0;
			return resource.ownerId === ownerId ? resource : void 0;
		},
		has(id) {
			return entries.has(id);
		},
		close,
		/** Agent 作用域退出：只关闭该 Agent 拥有的资源，并等待完成。 */
		async closeOwner(ownerId) {
			const ids = [...entries.values()].filter((resource) => resource.ownerId === ownerId).map((resource) => resource.id);
			return (await Promise.all(ids.map((id) => close(id)))).every((value) => value === "completed") ? "completed" : "failed";
		},
		/** 组件卸载：先禁止新转移，再关闭全部；返回是否有失败。 */
		async closeAll() {
			accepting = false;
			return (await Promise.all([...entries.keys()].map((id) => close(id)))).every((value) => value === "completed") ? "completed" : "failed";
		},
		size() {
			return entries.size;
		}
	};
}
function describeEmulatorPlan(request) {
	switch (request.action) {
		case "list": return "Run \"emulator -list-avds\" to read the configured AVD names. It does not start a VM and does not modify AVD data.";
		case "start": return `Start AVD ${request.avd} with "emulator -avd ${request.avd}". The emulator keeps running after this call until it is stopped explicitly, the agent scope exits, or the plugin unloads; it consumes CPU, memory and a console/ADB port.`;
		case "stop": return request.ownedResourceId ? `Stop the emulator instance this component started (owned id ${request.ownedResourceId}) and wait for it to exit.` : `Stop the emulator attached as ${request.serial} with "adb -s ${request.serial} emu kill". This does NOT claim ownership: any instance with that serial is stopped.`;
		case "delete": return `Delete AVD ${request.avd} with "avdmanager delete avd -n ${request.avd}". It removes the AVD definition and its data from disk.`;
		case "create": return `Create AVD ${request.avd} from the already installed system image ${request.installedSystemImage} and device profile ${request.deviceProfile} with "avdmanager create avd". Nothing is downloaded.`;
	}
}
async function adbText(deps, args) {
	return mapEmulatorRun(await runBounded(deps.services, {
		executable: deps.config.adbPath,
		args,
		cwd: deps.binding.root,
		mode: deps.binding.mode,
		workspaceRoot: deps.binding.workspaceRoot,
		...deps.binding.sessionId !== void 0 ? { sessionId: deps.binding.sessionId } : {},
		timeoutMs: deps.config.operationTimeoutMs,
		outputMaxBytes: deps.config.outputMaxBytes
	}, deps.exec.signal));
}
function mapEmulatorRun(run) {
	if (!run.ok) {
		if (run.failure.kind === "cancelled") return {
			ok: false,
			outcome: cancelled("emulator", "not-needed")
		};
		return {
			ok: false,
			outcome: blocked("emulator", "CAPABILITY_UNAVAILABLE", run.failure.message ?? "execution unavailable")
		};
	}
	if (run.result.aborted || run.result.timedOut) return {
		ok: false,
		outcome: run.result.aborted ? cancelled("emulator", run.result.cleanup === "completed" ? "completed" : "failed") : failed("emulator", "TIMEOUT", "the emulator command did not finish before its deadline")
	};
	return {
		ok: true,
		text: run.result.stdout.text,
		exitCode: run.result.exitCode
	};
}
/** 近似睡眠，可被调用信号取消；不占用进程。 */
async function delay(ms, signal) {
	if (signal.aborted) return false;
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			cleanup();
			resolve(true);
		}, ms);
		const onAbort = () => {
			cleanup();
			resolve(false);
		};
		const cleanup = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
/**
* 启动一个 AVD 并在 boot-ready 时把资源原子转移给调用方。
* 失败、取消或未观测到实例时都在本调用内终止并等待。
*/
async function startEmulator(deps, request, resources, adopt) {
	const avd = request.avd;
	const before = await adbText(deps, ["devices"]);
	if (!before.ok) return {
		ok: false,
		outcome: before.outcome
	};
	const beforeSerials = adbSerials(before.text);
	const ownerController = new AbortController();
	const startupController = new AbortController();
	const bridge = () => startupController.abort();
	deps.exec.signal.addEventListener("abort", bridge, { once: true });
	const startupTimeout = setTimeout(() => startupController.abort(), request.startupTimeoutMs ?? 3e5);
	let handle;
	let transferred = false;
	let cleaned;
	const cleanupOnce = async () => {
		if (cleaned !== void 0) return cleaned;
		cleaned = handle === void 0 ? "completed" : await closeHandle(handle);
		return cleaned;
	};
	try {
		let argv;
		try {
			const base = [
				deps.config.emulatorPath,
				"-avd",
				avd
			];
			if (deps.confineStart !== true || deps.binding.mode === "danger-full-access") argv = base;
			else {
				const confined = await deps.services.sandbox.confine(base, {
					mode: deps.binding.mode,
					workspaceRoot: deps.binding.workspaceRoot,
					...deps.binding.sessionId !== void 0 ? { sessionId: deps.binding.sessionId } : {}
				}, deps.exec.signal);
				if (!confined || !Array.isArray(confined.argv) || confined.argv.length === 0) throw new Error("sandbox confinement returned no argv");
				if (confined.enforcement !== "full") throw new Error(`sandbox confinement is ${confined.enforcement}, refusing to run`);
				argv = confined.argv;
			}
			if (deps.exec.signal.aborted) return {
				ok: false,
				outcome: cancelled("emulator.start", "not-needed")
			};
		} catch (error) {
			return {
				ok: false,
				outcome: blocked("emulator.start", "CAPABILITY_UNAVAILABLE", error instanceof Error ? error.message : String(error))
			};
		}
		try {
			handle = deps.services.subprocess.spawn({
				argv,
				cwd: deps.binding.root,
				stdio: {
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
					control: void 0
				},
				graceMs: 5e3,
				signal: ownerController.signal
			});
		} catch (error) {
			return {
				ok: false,
				outcome: blocked("emulator.start", "CAPABILITY_UNAVAILABLE", error instanceof Error ? error.message : String(error))
			};
		}
		const deadline = Date.now() + (request.startupTimeoutMs ?? 3e5);
		let serial;
		let booted = false;
		let probeFailure;
		while (Date.now() < deadline) {
			if (startupController.signal.aborted) break;
			const listed = await adbText(deps, ["devices"]);
			if (!listed.ok) {
				probeFailure = listed.outcome;
				break;
			}
			serial ??= newEmulatorSerial(beforeSerials, adbSerials(listed.text));
			if (serial) {
				const boot = await adbText(deps, [
					"-s",
					serial,
					"shell",
					"getprop",
					"sys.boot_completed"
				]);
				if (!boot.ok) {
					probeFailure = boot.outcome;
					break;
				}
				if (boot.text.trim() === "1") {
					booted = true;
					break;
				}
			}
			if (!await delay(deps.config.bootPollIntervalMs ?? 2e3, startupController.signal)) break;
		}
		if (probeFailure !== void 0 || !booted || !serial || startupController.signal.aborted) {
			const cleanup = await cleanupOnce();
			if (probeFailure !== void 0 && probeFailure.status === "blocked") {
				const termination = cleanup === "completed" ? `the started process was terminated (cleanup: ${cleanup}).` : `termination of the started process was attempted but its exit is not confirmed; the process may still be running (cleanup: ${cleanup}).`;
				return {
					ok: false,
					outcome: outcome("effect-unknown", "emulator.start", {
						cleanup,
						error: {
							code: cleanup === "failed" ? "CLEANUP_FAILED" : "EFFECT_UNKNOWN",
							message: `AVD ${avd} emulator process was already started, then a follow-up probe was refused (${probeFailure.error?.message ?? "blocked"}); ${termination} Termination is not a rollback: the AVD may have been modified. Not retried.`
						}
					})
				};
			}
			if (probeFailure !== void 0) return {
				ok: false,
				outcome: {
					...probeFailure,
					action: "emulator.start",
					cleanup,
					...cleanup === "failed" ? { error: {
						code: "CLEANUP_FAILED",
						message: `emulator.start failed (${probeFailure.error?.message ?? probeFailure.status}) and the started process did not report exit`
					} } : {}
				}
			};
			const outcome$1 = startupController.signal.aborted && !deps.exec.signal.aborted ? failed("emulator.start", "TIMEOUT", `AVD ${avd} did not reach boot-complete before its deadline`) : deps.exec.signal.aborted ? cancelled("emulator.start", cleanup) : failed("emulator.start", "EFFECT_UNKNOWN", `AVD ${avd} started but no boot-complete emulator serial was observed`);
			return {
				ok: false,
				outcome: cleanup === "failed" && outcome$1.status !== "cancelled" ? {
					...outcome$1,
					cleanup: "failed",
					error: {
						code: "CLEANUP_FAILED",
						message: `${outcome$1.error?.message ?? "start failed"}; the started process did not report exit`
					}
				} : {
					...outcome$1,
					cleanup
				}
			};
		}
		deps.exec.signal.removeEventListener("abort", bridge);
		clearTimeout(startupTimeout);
		const resource = {
			id: `owned-${randomUUID()}`,
			ownerId: deps.exec.agent?.id ?? "unknown",
			avd,
			serial,
			handle: {
				terminate: () => handle?.terminate(),
				waitForExit: (signal) => handle?.waitForExit(signal) ?? Promise.resolve(true)
			},
			ownerController
		};
		try {
			adopt(resource);
		} catch (error) {
			const cleanup = await cleanupOnce();
			return {
				ok: false,
				outcome: blocked("emulator.start", "CAPABILITY_UNAVAILABLE", `${error instanceof Error ? error.message : String(error)} (cleanup: ${cleanup})`)
			};
		}
		transferred = true;
		return {
			ok: true,
			result: {
				ownedResourceId: resource.id,
				serial,
				avd
			}
		};
	} finally {
		deps.exec.signal.removeEventListener("abort", bridge);
		clearTimeout(startupTimeout);
		if (!transferred && handle !== void 0) await cleanupOnce();
	}
}
const closeHandle = (handle) => terminateBounded(handle, 3e4);
/** list / create / delete / external stop：都是有界的一次进程。 */
async function runBoundedEmulatorAction(deps, request) {
	const run = (executable, args, action) => runBounded(deps.services, {
		executable,
		args,
		cwd: deps.binding.root,
		mode: deps.binding.mode,
		workspaceRoot: deps.binding.workspaceRoot,
		...deps.binding.sessionId !== void 0 ? { sessionId: deps.binding.sessionId } : {},
		timeoutMs: deps.config.operationTimeoutMs,
		outputMaxBytes: deps.config.outputMaxBytes
	}, deps.exec.signal).then((outcome) => ({
		outcome,
		action
	}));
	if (request.action === "list") {
		const { outcome: run1, action } = await run(deps.config.emulatorPath, ["-list-avds"], "emulator.list");
		const mapped = mapEmulatorRun(run1);
		if (!mapped.ok) return mapped.outcome;
		return outcome("succeeded", action, { evidence: parseAvdList(mapped.text).map((avd) => ({
			kind: "avd",
			source: avd
		})) });
	}
	if (request.action === "delete" || request.action === "create") {
		if (!deps.config.avdmanagerPath) return blocked(`emulator.${request.action}`, "CAPABILITY_UNAVAILABLE", "avdmanager executable is not configured (avdmanagerPath)");
		const args = request.action === "delete" ? [
			"delete",
			"avd",
			"-n",
			request.avd
		] : [
			"create",
			"avd",
			"-n",
			request.avd,
			"-k",
			request.installedSystemImage,
			"--device",
			request.deviceProfile
		];
		const { outcome: run1, action } = await run(deps.config.avdmanagerPath, args, `emulator.${request.action}`);
		const mapped = mapEmulatorRun(run1);
		if (!mapped.ok) return mapped.outcome;
		const ok = mapped.exitCode === 0;
		return outcome(ok ? "succeeded" : "failed", action, {
			evidence: [{
				kind: "avd",
				source: request.avd
			}],
			...ok ? {} : { error: {
				code: "CAPABILITY_UNAVAILABLE",
				message: `avdmanager exited with ${mapped.exitCode}`
			} }
		});
	}
	const serial = request.serial;
	const { outcome: run1, action } = await run(deps.config.adbPath, [
		"-s",
		serial,
		"emu",
		"kill"
	], "emulator.stop");
	const mapped = mapEmulatorRun(run1);
	if (!mapped.ok) return mapped.outcome;
	const ok = mapped.exitCode === 0;
	return outcome(ok ? "succeeded" : "failed", action, {
		evidence: [{
			kind: "device",
			source: serial
		}],
		cleanup: "not-needed",
		...ok ? {} : { error: {
			code: "CAPABILITY_UNAVAILABLE",
			message: `adb emu kill exited with ${mapped.exitCode}`
		} }
	});
}
//#endregion
//#region src/platform/paths.ts
/**
* Pure host-path syntax used by platform-independent/static inputs.
* Recognising Windows syntax does not enable Windows execution; dynamic execution
* still requires a supported adapter and canonical filesystem containment.
*/
function isAbsoluteHostPathSyntax(path) {
	return posix.isAbsolute(path) || win32.isAbsolute(path);
}
//#endregion
//#region src/android/lib/execution/screenshot.ts
/**
* 共享截图链：`screencap -p <设备文件>` → `pull` → 工作区核对，设备副本由调用方 finally 清理。
*
* 该链同时被 journey 的 screenshot 步骤与 `satellite_android_device` 的独立截图使用，
* 因此这里只依赖一个很小的执行端口：
* - 端口负责把设备参数拼成真实 adb 调用（包括 `-L <endpoint>` 与 `-s <serial>`）；
* - 端口负责登记设备临时文件（实现 `DeviceCleanup.own` 的调用方必须同时保留删除责任）。
*
* 不变量：
* - 输出目录必须已存在、目标文件必须不存在：不把旧产物当成新截图；
* - screencap 与 pull 的非零退出都算失败，不只看进程是否启动；
* - 拉回后必须经文件系统核对存在、非空并取摘要，空文件不算截图；
* - 本模块不删除设备文件，也不把清理失败当成成功。
*/
/** 设备上的临时目录：所有截图中间产物都写在这里，并由调用方在 finally 清理。 */
const DEVICE_TMP_DIR = "/data/local/tmp";
/** 截图产物摘要的限量读取上限。 */
const SCREENSHOT_DIGEST_MAX_BYTES = 16 * 1024 * 1024;
const sha256$3 = (value) => createHash("sha256").update(value).digest("hex");
/** 设备临时路径：只由本模块生成，不接受调用方提供。 */
function deviceTempPath(suffix, token) {
	const safe = suffix.replace(/[^A-Za-z0-9._-]/gu, "");
	return `${DEVICE_TMP_DIR}/satellite-${token}${safe ? `.${safe}` : ""}`;
}
/** 输出目录必须已存在，目标文件必须尚未存在。 */
async function checkOutput(deps, output) {
	const parent = output.includes("/") ? output.slice(0, output.lastIndexOf("/")) : ".";
	const parentTarget = await deps.fs.resolve(parent, {
		cwd: deps.binding.root,
		signal: deps.signal
	});
	const parentInfo = await deps.fs.stat(parentTarget, deps.signal);
	if (!parentInfo || parentInfo.type !== "directory") return {
		ok: false,
		code: "TARGET_REQUIRED",
		detail: `output directory does not exist in the workspace: ${parent}`
	};
	const target = await deps.fs.resolve(output, {
		cwd: deps.binding.root,
		signal: deps.signal
	});
	if (await deps.fs.stat(target, deps.signal)) return {
		ok: false,
		code: "TARGET_CHANGED",
		detail: `output already exists; screenshots never overwrite an existing file: ${output}`
	};
	return { ok: true };
}
/** 拉回产物后用文件系统核对存在、非空与摘要；核对不了就不算成功。 */
async function verifyArtifact(deps, output) {
	const target = await deps.fs.resolve(output, {
		cwd: deps.binding.root,
		signal: deps.signal
	});
	const info = await deps.fs.stat(target, deps.signal);
	if (!info || info.type !== "file") return {
		ok: false,
		detail: `pulled screenshot is missing or not a regular file: ${output}`
	};
	if ((info.size ?? 0) <= 0) return {
		ok: false,
		detail: `pulled screenshot is empty: ${output}`
	};
	try {
		const bytes = await deps.fs.readBytes(target, deps.signal, SCREENSHOT_DIGEST_MAX_BYTES);
		return {
			ok: true,
			evidence: {
				kind: "artifact",
				source: deps.fs.processPath(target),
				digest: sha256$3(bytes)
			}
		};
	} catch (error) {
		return {
			ok: false,
			detail: `pulled screenshot could not be read back for verification: ${error instanceof Error ? error.message : String(error)}`
		};
	}
}
function stderrTail(value) {
	const tail = value.trim().slice(-512);
	return tail.length > 0 ? `: ${tail}` : "";
}
/**
* 执行一次截图：前置检查 → screencap → pull → 核对。
* 设备文件由调用方通过 `port.ownDeviceFile` 登记并在自己的 finally 中删除。
*/
async function captureScreenshot(deps, request) {
	const checked = await checkOutput(deps, request.output);
	if (!checked.ok) return {
		ok: false,
		status: "blocked",
		code: checked.code,
		detail: checked.detail
	};
	const devicePath = deviceTempPath("png", request.token);
	deps.port.ownDeviceFile(devicePath);
	const capture = await deps.port.run([
		"shell",
		"screencap",
		"-p",
		devicePath
	], { effect: true });
	if (!capture.ok) return capture;
	if (capture.result.truncated) return {
		ok: false,
		status: "failed",
		detail: "screencap produced unexpected truncated output; the device file was not confirmed"
	};
	if (capture.result.exitCode !== 0) return {
		ok: false,
		status: "failed",
		detail: `screencap exited with ${capture.result.exitCode}${stderrTail(capture.result.stderr)}`
	};
	const pull = await deps.port.run([
		"pull",
		devicePath,
		request.output
	]);
	if (!pull.ok) return pull;
	if (pull.result.exitCode !== 0) return {
		ok: false,
		status: "failed",
		detail: `could not pull the screenshot from the device${stderrTail(pull.result.stderr)}`
	};
	const verified = await verifyArtifact(deps, request.output);
	if (!verified.ok) return {
		ok: false,
		status: "failed",
		detail: verified.detail
	};
	return {
		ok: true,
		evidence: verified.evidence,
		devicePath
	};
}
const MAX_TEXT_LENGTH = 1024;
const MAX_WAIT_MS = 3e4;
/** 一次 UI dump 的文本上限。 */
const UI_DUMP_MAX_BYTES = 4 * 1024 * 1024;
/** 允许的按键白名单（`input keyevent` 的 KEYCODE_* 名）。 */
const JOURNEY_KEYS = Object.freeze([
	"KEYCODE_HOME",
	"KEYCODE_BACK",
	"KEYCODE_ENTER",
	"KEYCODE_DEL",
	"KEYCODE_TAB",
	"KEYCODE_ESCAPE",
	"KEYCODE_MENU",
	"KEYCODE_APP_SWITCH",
	"KEYCODE_DPAD_UP",
	"KEYCODE_DPAD_DOWN",
	"KEYCODE_DPAD_LEFT",
	"KEYCODE_DPAD_RIGHT",
	"KEYCODE_DPAD_CENTER",
	"KEYCODE_MOVE_HOME",
	"KEYCODE_MOVE_END",
	"KEYCODE_PAGE_UP",
	"KEYCODE_PAGE_DOWN"
]);
/** adb serial：不接受空值、选项形状或 shell/argv 危险字符。 */
function parseSerial$1(value) {
	const serial = requireText(value, "serial", 128);
	if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(serial)) throw new ArgumentError("serial must match [A-Za-z0-9][A-Za-z0-9._:-]* (no spaces, leading \"-\" or shell characters)");
	return serial;
}
/** 应用包名：只允许点分标识符，避免把任意串拼进设备 shell。 */
function parsePackageName$1(value, where) {
	const name = requireText(value, where, 255);
	if (!/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/u.test(name)) throw new ArgumentError(`${where} must be a dotted package name`);
	return name;
}
/**
* AOSP adb_shell joins argv with spaces without escaping (client/commandline.cpp).
* Quote the encoded value as one POSIX remote-shell argument, including apostrophes.
* InputShellCommand.runText reads a positional arg (so leading '-' is text), then
* sendText replaces %s with spaces and uses KeyCharacterMap.VIRTUAL_KEYBOARD.
* No lossless literal %s escape exists in this single-command contract. Printable
* ASCII excludes controls; Unicode needs device keyboard evidence, not shell quoting.
* Sources: https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/client/commandline.cpp
* https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/services/core/java/com/android/server/input/InputShellCommand.java
*/
const INPUT_TEXT_PATTERN = /^[\x20-\x7e]+$/u;
function encodeInputText(value) {
	if (typeof value !== "string") throw new ArgumentError("text must be a string");
	requireText(value, "text", MAX_TEXT_LENGTH);
	if (!INPUT_TEXT_PATTERN.test(value)) throw new ArgumentError("text must contain printable ASCII only; Unicode input is not supported by this virtual-keyboard contract");
	if (value.includes("%s")) throw new ArgumentError("text cannot contain literal %s: Android input text converts that exact sequence to a space");
	return value.replaceAll(" ", "%s");
}
function quoteInputText(encoded) {
	return `'${encoded.replaceAll("'", "'\"'\"'")}'`;
}
function parseStep(value, index) {
	const where = `steps[${index}]`;
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ArgumentError(`${where} must be an object`);
	const step = value;
	const action = requireEnum(step.action, `${where}.action`, [
		"tap",
		"text",
		"key",
		"wait",
		"assert-foreground",
		"assert-ui-text",
		"screenshot"
	]);
	switch (action) {
		case "tap":
			rejectUnknownKeys(step, [
				"action",
				"x",
				"y"
			], where);
			return {
				action,
				x: requireInteger(step.x, `${where}.x`, 0, 1e5),
				y: requireInteger(step.y, `${where}.y`, 0, 1e5)
			};
		case "text": {
			rejectUnknownKeys(step, ["action", "text"], where);
			const text = requireText(step.text, `${where}.text`, MAX_TEXT_LENGTH);
			encodeInputText(text);
			return {
				action,
				text
			};
		}
		case "key":
			rejectUnknownKeys(step, ["action", "key"], where);
			return {
				action,
				key: requireEnum(step.key, `${where}.key`, JOURNEY_KEYS)
			};
		case "wait":
			rejectUnknownKeys(step, ["action", "ms"], where);
			return {
				action,
				ms: requireInteger(step.ms, `${where}.ms`, 1, MAX_WAIT_MS)
			};
		case "assert-foreground":
			rejectUnknownKeys(step, ["action", "package"], where);
			return {
				action,
				packageName: parsePackageName$1(step.package, `${where}.package`)
			};
		case "assert-ui-text":
			rejectUnknownKeys(step, ["action", "text"], where);
			return {
				action,
				text: requireText(step.text, `${where}.text`, 512)
			};
		case "screenshot":
			rejectUnknownKeys(step, ["action", "output"], where);
			return {
				action,
				output: requireRelativePath(step.output, `${where}.output`)
			};
	}
}
/** 严格解析：未知字段、未知动作、越界值与超长文本都在启动前拒绝。 */
function parseJourneyRequest(args) {
	if (typeof args !== "object" || args === null || Array.isArray(args)) throw new ArgumentError("journey arguments must be an object");
	const record = args;
	rejectUnknownKeys(record, [
		"serial",
		"applicationId",
		"steps"
	]);
	const serial = parseSerial$1(record.serial);
	const applicationId = parsePackageName$1(record.applicationId, "applicationId");
	if (!Array.isArray(record.steps)) throw new ArgumentError("steps must be an array");
	if (record.steps.length === 0) throw new ArgumentError("steps must not be empty");
	if (record.steps.length > 30) throw new ArgumentError(`steps must contain at most 30 entries`);
	return Object.freeze({
		serial,
		applicationId,
		steps: Object.freeze(record.steps.map((step, index) => Object.freeze(parseStep(step, index))))
	});
}
/** 供批准理由使用的计划描述：写哪些设备临时文件、拉回哪些工作区路径都要出现。 */
function describeJourneyPlan(request) {
	const shots = request.steps.filter((step) => step.action === "screenshot");
	const asserts = request.steps.filter((step) => step.action === "assert-ui-text" || step.action === "assert-foreground").length;
	return [
		`Run a bounded UI journey of ${request.steps.length} steps (max 30) on device "${request.serial}" for ${request.applicationId}.`,
		"Every step is one fixed adb command; no shell strings and no arbitrary commands are accepted.",
		"Taps, text input and key events change real device UI state.",
		shots.length > 0 ? `Screenshots are captured on the device under ${DEVICE_TMP_DIR} and pulled into the workspace at: ${shots.map((step) => step.output).join(", ")}; device copies are deleted afterwards.` : "No screenshots are captured.",
		asserts > 0 ? "UI assertions dump the on-device view hierarchy to a device temporary file, read it back as bounded text, and delete the device copy afterwards." : "No UI assertions run.",
		"On-device effects happen outside the file sandbox; the session sandbox only covers workspace writes."
	].join(" ");
}
/**
* 只构造 adb 之后的参数：可执行文件由 `runBounded` 通过 `executable` 统一前置，
* 两处都加会把 adb 拼两次。
*/
const adb$1 = (deps, serial, args) => [
	...deps.serverEndpoint !== void 0 ? ["-L", deps.serverEndpoint] : [],
	"-s",
	serial,
	...args
];
/** 从 `dumpsys activity activities` 文本里读出前台包名；读不出返回 undefined。 */
function parseForegroundPackage(text) {
	for (const line of text.split("\n")) {
		if (!/(mResumedActivity|topResumedActivity|ResumedActivity)/u.test(line)) continue;
		const match = /\s([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+)\//u.exec(line);
		if (match?.[1]) return match[1];
	}
}
/** 从 uiautomator dump 的 XML 文本里取出全部节点 text 属性（已解转义）。 */
function parseUiTexts(xml) {
	const texts = [];
	const pattern = /\stext="([^"]*)"/gu;
	let match;
	while ((match = pattern.exec(xml)) !== null) texts.push(unescapeXml(match[1] ?? ""));
	return texts;
}
function unescapeXml(value) {
	return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", "\"").replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}
const sha256$2 = (value) => createHash("sha256").update(value).digest("hex");
function frozen$1(status, action, extra) {
	return Object.freeze({
		status,
		action,
		evidence: Object.freeze([...extra.evidence ?? []]),
		cleanup: extra.cleanup ?? "not-needed",
		...extra.error ? { error: Object.freeze({ ...extra.error }) } : {},
		steps: Object.freeze([...extra.steps])
	});
}
/** 跑一条固定 argv；返回结果或"运行层面失败"。 */
async function runCommand$1(context, args, options = {}) {
	const { deps, request } = context;
	if (deps.exec.signal.aborted) return {
		ok: false,
		outcome: {
			ok: false,
			status: "cancelled",
			code: "CANCELLED",
			detail: "cancelled before the next step"
		}
	};
	const remaining = context.deadline - Date.now();
	if (remaining <= 0) return {
		ok: false,
		outcome: {
			ok: false,
			status: "failed",
			code: "TIMEOUT",
			detail: "journey deadline exceeded before the next step"
		}
	};
	const timeoutMs = Math.min(options.timeoutMs ?? 3e4, remaining);
	const run = await runBounded({
		sandbox: deps.sandbox,
		subprocess: deps.subprocess
	}, {
		executable: deps.adbPath,
		args,
		cwd: deps.binding.root,
		mode: deps.binding.mode,
		workspaceRoot: deps.binding.workspaceRoot,
		...deps.binding.sessionId !== void 0 ? { sessionId: deps.binding.sessionId } : {},
		timeoutMs,
		outputMaxBytes: options.outputMaxBytes ?? Math.min(deps.outputMaxBytes, 1024 * 1024),
		...options.stdin !== void 0 ? { stdin: options.stdin } : {}
	}, deps.exec.signal);
	if (run.ok && options.effect === true) context.effect.started = true;
	if (!run.ok) return run.failure.kind === "cancelled" ? {
		ok: false,
		outcome: {
			ok: false,
			status: "cancelled",
			code: "CANCELLED",
			detail: "cancelled"
		}
	} : {
		ok: false,
		outcome: {
			ok: false,
			status: "blocked",
			detail: run.failure.message
		}
	};
	if (run.result.aborted) return {
		ok: false,
		outcome: {
			ok: false,
			status: "cancelled",
			code: "CANCELLED",
			detail: "cancelled while running the device command"
		}
	};
	if (run.result.timedOut) return {
		ok: false,
		outcome: {
			ok: false,
			status: "failed",
			code: "TIMEOUT",
			detail: `device command exceeded ${timeoutMs}ms`
		}
	};
	if (run.result.cleanup === "failed") return {
		ok: false,
		outcome: {
			ok: false,
			status: "failed",
			code: "CLEANUP_FAILED",
			detail: "device command could not be confirmed terminated"
		}
	};
	return {
		ok: true,
		stdout: run.result.stdout.text,
		stderr: run.result.stderr.text,
		truncated: run.result.stdout.truncated,
		exitCode: run.result.exitCode
	};
}
/** 删除一个设备临时文件；失败只记清理状态，不掩盖主结果。 */
async function removeDeviceFile$1(context, path) {
	const { deps, request } = context;
	if (deps.cleanup) return deps.cleanup.remove(path);
	const run = await runBounded({
		sandbox: deps.sandbox,
		subprocess: deps.subprocess
	}, {
		executable: deps.adbPath,
		args: adb$1(deps, request.serial, [
			"shell",
			"rm",
			"-f",
			path
		]),
		cwd: deps.binding.root,
		mode: deps.binding.mode,
		workspaceRoot: deps.binding.workspaceRoot,
		...deps.binding.sessionId !== void 0 ? { sessionId: deps.binding.sessionId } : {},
		timeoutMs: 5e3,
		outputMaxBytes: 16 * 1024
	}, new AbortController().signal);
	if (!run.ok) return false;
	return run.result.exitCode === 0 && !run.result.aborted && !run.result.timedOut;
}
/**
* journey 的 screenshot 步骤与设备工具的独立截图共用同一条链。
* 本层只负责把共享模块接到 journey 的有界命令端口与 cleanup 记账上。
*/
async function runScreenshot(context, step) {
	const { deps, request } = context;
	const result = await captureScreenshot({
		fs: deps.fs,
		binding: deps.binding,
		serial: request.serial,
		outputMaxBytes: deps.outputMaxBytes,
		signal: deps.exec.signal,
		port: {
			async run(args, options) {
				const run = await runCommand$1(context, adb$1(deps, request.serial, args), options);
				if (!run.ok) return {
					ok: false,
					status: run.outcome.status ?? "failed",
					...run.outcome.code !== void 0 ? { code: run.outcome.code } : {},
					detail: run.outcome.detail ?? "device command failed"
				};
				return {
					ok: true,
					result: {
						stdout: run.stdout,
						stderr: run.stderr,
						truncated: run.truncated,
						exitCode: run.exitCode
					}
				};
			},
			ownDeviceFile(path) {
				context.cleanupPaths.add(path);
				deps.cleanup?.own(path);
			}
		}
	}, {
		output: step.output,
		token: context.token
	});
	if (!result.ok) return {
		ok: false,
		status: result.status === "effect-unknown" ? "failed" : result.status,
		...result.code !== void 0 ? { code: result.code } : {},
		detail: result.detail
	};
	return {
		ok: true,
		evidence: [result.evidence]
	};
}
async function runAssertForeground(context, step) {
	const dump = await runCommand$1(context, adb$1(context.deps, context.request.serial, [
		"shell",
		"dumpsys",
		"activity",
		"activities"
	]), { outputMaxBytes: Math.min(context.deps.outputMaxBytes, 2 * 1024 * 1024) });
	if (!dump.ok) return dump.outcome;
	if (dump.truncated) return {
		ok: false,
		status: "failed",
		detail: "activity dump was truncated, so the foreground activity could not be judged"
	};
	const foreground = parseForegroundPackage(dump.stdout);
	if (foreground === void 0) return {
		ok: false,
		status: "failed",
		detail: "could not read a foreground activity from the device dump"
	};
	if (foreground !== step.packageName) return {
		ok: false,
		status: "failed",
		detail: `expected foreground ${step.packageName} but the device reports ${foreground}`
	};
	return {
		ok: true,
		evidence: [{
			kind: "assertion",
			source: `foreground=${foreground}`
		}]
	};
}
async function runAssertUiText(context, step) {
	const devicePath = deviceTempPath("xml", context.token);
	context.cleanupPaths.add(devicePath);
	context.deps.cleanup?.own(devicePath);
	const dump = await runCommand$1(context, adb$1(context.deps, context.request.serial, [
		"shell",
		"uiautomator",
		"dump",
		devicePath
	]), { effect: true });
	if (!dump.ok) return dump.outcome;
	const read = await runCommand$1(context, adb$1(context.deps, context.request.serial, [
		"exec-out",
		"cat",
		devicePath
	]), { outputMaxBytes: Math.min(context.deps.outputMaxBytes, UI_DUMP_MAX_BYTES) });
	if (!read.ok) return read.outcome;
	if (read.truncated) return {
		ok: false,
		status: "failed",
		detail: "view hierarchy was truncated before it could be parsed; the assertion is unverified"
	};
	const texts = parseUiTexts(read.stdout);
	if (texts.length === 0) return {
		ok: false,
		status: "failed",
		detail: "view hierarchy contained no readable text nodes; the assertion is unverified"
	};
	if (!texts.includes(step.text)) {
		const sample = texts.filter((text) => text.length > 0).slice(0, 8);
		return {
			ok: false,
			status: "failed",
			detail: `expected visible text ${JSON.stringify(step.text)} was not found; observed: ${JSON.stringify(sample)}`
		};
	}
	return {
		ok: true,
		evidence: [{
			kind: "assertion",
			source: `visible text ${JSON.stringify(step.text)}`,
			digest: sha256$2(step.text)
		}]
	};
}
/**
* 执行一次有界 UI 旅程。
* 断言失败即停止；每一步的 argv 都是固定形状，取消/超时都会先终止进程再返回。
*/
async function runJourney(deps, request, now) {
	const startedAt = typeof now === "number" ? now : now.getTime();
	const context = {
		deps,
		request,
		token: `${startedAt.toString(36)}-${randomUUID().slice(0, 8)}`,
		deadline: startedAt + deps.operationTimeoutMs,
		cleanupPaths: /* @__PURE__ */ new Set(),
		effect: { started: false }
	};
	const steps = [];
	const collected = [];
	let failure;
	let stoppedIndex = -1;
	if (!isAbsoluteHostPathSyntax(deps.adbPath)) return frozen$1("blocked", "journey", {
		error: {
			code: "CAPABILITY_UNAVAILABLE",
			message: "adb executable was not resolved to an absolute path"
		},
		steps
	});
	try {
		for (const [index, step] of request.steps.entries()) {
			if (failure) {
				steps.push({
					index,
					action: step.action,
					status: "skipped",
					evidence: []
				});
				continue;
			}
			const result = await executeStep(context, step);
			if (result.ok) {
				steps.push({
					index,
					action: step.action,
					status: "succeeded",
					evidence: result.evidence ?? []
				});
				collected.push(...result.evidence ?? []);
			} else {
				failure = result;
				stoppedIndex = index;
				steps.push({
					index,
					action: step.action,
					status: "failed",
					...result.detail !== void 0 ? { detail: result.detail } : {},
					evidence: result.evidence ?? []
				});
			}
		}
	} finally {
		for (const path of [...context.cleanupPaths]) if (await removeDeviceFile$1(context, path)) context.cleanupPaths.delete(path);
	}
	const cleanupFailed = context.cleanupPaths.size > 0;
	const cleanup = cleanupFailed ? "failed" : "completed";
	if (!failure && !cleanupFailed) return frozen$1("succeeded", "journey", {
		evidence: collected,
		cleanup,
		steps
	});
	if (!failure) return frozen$1("failed", "journey", {
		evidence: collected,
		cleanup,
		steps,
		error: {
			code: "CLEANUP_FAILED",
			message: "some device temporary files could not be removed"
		}
	});
	const alreadyChangedDevice = context.effect.started || steps.some((entry) => entry.status === "succeeded");
	if (failure.status === "cancelled") return frozen$1("cancelled", "journey", {
		evidence: collected,
		cleanup,
		steps,
		...alreadyChangedDevice ? { error: {
			code: "CANCELLED",
			message: `cancelled after device commands already ran (device state may have changed; not retried automatically; device temp cleanup: ${cleanup})`
		} } : {}
	});
	if (failure.status === "blocked" && !alreadyChangedDevice) return frozen$1("blocked", "journey", {
		evidence: collected,
		cleanup,
		steps,
		error: {
			code: failure.code ?? "CAPABILITY_UNAVAILABLE",
			message: failure.detail ?? "journey could not start"
		}
	});
	if (failure.status === "blocked") return frozen$1("failed", "journey", {
		evidence: collected,
		cleanup,
		steps,
		error: {
			code: failure.code ?? "CAPABILITY_UNAVAILABLE",
			message: `${failure.detail ?? "step could not start"} (earlier steps already changed device state)`
		}
	});
	return frozen$1("failed", "journey", {
		evidence: collected,
		cleanup,
		steps,
		error: {
			code: cleanupFailed ? "CLEANUP_FAILED" : failure.code ?? "CAPABILITY_UNAVAILABLE",
			message: `${failure.detail ?? "step failed"}${stoppedIndex >= 0 ? ` (stopped at step ${stoppedIndex}; remaining steps were not executed)` : ""}`
		}
	});
}
async function executeStep(context, step) {
	const { deps, request } = context;
	const signal = deps.exec.signal;
	switch (step.action) {
		case "tap": {
			const run = await runCommand$1(context, adb$1(deps, request.serial, [
				"shell",
				"input",
				"tap",
				String(step.x),
				String(step.y)
			]), { effect: true });
			if (!run.ok) return run.outcome;
			return {
				ok: true,
				evidence: [{
					kind: "device-action",
					source: `tap ${step.x},${step.y}`
				}]
			};
		}
		case "text": {
			const encoded = encodeInputText(step.text);
			const run = await runCommand$1(context, adb$1(deps, request.serial, [
				"shell",
				"input",
				"text",
				quoteInputText(encoded)
			]), { effect: true });
			if (!run.ok) return run.outcome;
			return {
				ok: true,
				evidence: [{
					kind: "device-action",
					source: `input text (${encoded.length} chars)`
				}]
			};
		}
		case "key": {
			const run = await runCommand$1(context, adb$1(deps, request.serial, [
				"shell",
				"input",
				"keyevent",
				step.key
			]), { effect: true });
			if (!run.ok) return run.outcome;
			return {
				ok: true,
				evidence: [{
					kind: "device-action",
					source: `keyevent ${step.key}`
				}]
			};
		}
		case "wait": {
			const remaining = context.deadline - Date.now();
			if (remaining <= 0) return {
				ok: false,
				status: "failed",
				code: "TIMEOUT",
				detail: "journey deadline exceeded before the wait step"
			};
			if (step.ms > remaining) return {
				ok: false,
				status: "failed",
				code: "TIMEOUT",
				detail: `requested wait of ${step.ms}ms exceeds the remaining journey budget of ${remaining}ms`
			};
			if (!await new Promise((resolve) => {
				if (signal.aborted) {
					resolve(false);
					return;
				}
				const timer = setTimeout(() => {
					cleanup();
					resolve(true);
				}, step.ms);
				const onAbort = () => {
					cleanup();
					resolve(false);
				};
				const cleanup = () => {
					clearTimeout(timer);
					signal.removeEventListener("abort", onAbort);
				};
				signal.addEventListener("abort", onAbort, { once: true });
			})) return {
				ok: false,
				status: "cancelled",
				code: "CANCELLED",
				detail: "journey cancelled during a wait step"
			};
			return {
				ok: true,
				evidence: [{
					kind: "device-action",
					source: `wait ${step.ms}ms`
				}]
			};
		}
		case "assert-foreground": return runAssertForeground(context, step);
		case "assert-ui-text": return runAssertUiText(context, step);
		case "screenshot": return runScreenshot(context, step);
	}
}
//#endregion
//#region src/android/lib/execution/capture.ts
const CAPTURE_ACTIONS = Object.freeze([
	"logcat",
	"record",
	"perfetto",
	"memory"
]);
/** logcat dump 模式的固定尾部行数：不给调用方任意 `-t` 的自由度。 */
const LOG_DUMP_LINES = 2e3;
/** perfetto 配置文件的读入上限。 */
const PERFETTO_CONFIG_MAX_BYTES = 256 * 1024;
/** 文本产物写回后的读回校验上限。 */
const TEXT_ARTIFACT_MAX_BYTES = 64 * 1024 * 1024;
/** 二进制产物摘要的限量读取上限：只对前缀取摘要并在证据里写明范围。 */
const ARTIFACT_DIGEST_MAX_BYTES = 16 * 1024 * 1024;
/** 设备临时文件删除的硬上限。 */
const CAPTURE_CLEANUP_TIMEOUT_MS = 5e3;
function parseSerial(value) {
	const serial = requireText(value, "serial", 128);
	if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(serial)) throw new ArgumentError("serial must match [A-Za-z0-9][A-Za-z0-9._:-]* (no spaces, leading \"-\" or shell characters)");
	return serial;
}
function parsePackageName(value, where) {
	const name = requireText(value, where, 255);
	if (!/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/u.test(name)) throw new ArgumentError(`${where} must be a dotted package name`);
	return name;
}
/** 严格解析：未知字段、未知动作与越界时长都在启动任何进程之前拒绝。 */
function parseCaptureRequest(args) {
	if (typeof args !== "object" || args === null || Array.isArray(args)) throw new ArgumentError("capture arguments must be an object");
	const record = args;
	rejectUnknownKeys(record, [
		"action",
		"serial",
		"applicationId",
		"durationSeconds",
		"output",
		"configPath"
	]);
	const action = requireEnum(record.action, "action", CAPTURE_ACTIONS);
	const serial = parseSerial(record.serial);
	const applicationId = record.applicationId === void 0 ? void 0 : parsePackageName(record.applicationId, "applicationId");
	const durationSeconds = requireInteger(record.durationSeconds, "durationSeconds", 1, 120);
	const output = requireRelativePath(record.output, "output");
	if (action === "perfetto") {
		if (record.configPath === void 0) throw new ArgumentError("configPath is required for perfetto (a workspace-relative text config that already exists)");
		return Object.freeze({
			action,
			serial,
			durationSeconds,
			output,
			...applicationId !== void 0 ? { applicationId } : {},
			configPath: requireRelativePath(record.configPath, "configPath")
		});
	}
	if (record.configPath !== void 0) throw new ArgumentError(`configPath is only valid for perfetto, not for ${action}`);
	return Object.freeze({
		action,
		serial,
		durationSeconds,
		output,
		...applicationId !== void 0 ? { applicationId } : {}
	});
}
const actionDetail = {
	logcat: `dump the last ${LOG_DUMP_LINES} logcat lines (-d) and write them to the workspace`,
	record: "record the device screen with screenrecord and pull the video into the workspace",
	perfetto: "run perfetto with the given text config from stdin and pull the trace into the workspace",
	memory: "dump dumpsys meminfo for the application and write it to the workspace"
};
/** 供批准理由使用的计划描述：设备端副作用与工作区落点都必须出现。 */
function describeCapturePlan(request) {
	const deviceWrites = request.action === "record" || request.action === "perfetto";
	return [
		request.action === "logcat" || request.action === "memory" ? `Capture "${request.action}" on device "${request.serial}" as a single bounded dump (process budget ${request.durationSeconds}s): ${actionDetail[request.action]}.` : `Capture "${request.action}" on device "${request.serial}" for at most ${request.durationSeconds}s: ${actionDetail[request.action]}.`,
		request.applicationId !== void 0 ? `Target application: ${request.applicationId}.` : "No application filter.",
		`Workspace output: ${request.output}.`,
		request.configPath !== void 0 ? `Perfetto config read from the workspace: ${request.configPath}.` : "",
		deviceWrites ? `A temporary trace file is written on the device under ${PERFETTO_DEVICE_DIR} (perfetto cannot write ${DEVICE_TMP_DIR} on this platform), then pulled into the workspace and deleted from the device.` : "No device files are written; output is transferred as bounded text.",
		"The capture window is bounded by the given duration plus a fixed settle budget; on-device effects are not confined by the file sandbox."
	].filter((line) => line.length > 0).join(" ");
}
const sha256$1 = (value) => createHash("sha256").update(value).digest("hex");
function frozen(status, extra) {
	return Object.freeze({
		status,
		action: "capture",
		evidence: Object.freeze([...extra.evidence ?? []]),
		cleanup: extra.cleanup ?? "not-needed",
		...extra.error ? { error: Object.freeze({ ...extra.error }) } : {},
		artifacts: Object.freeze([...extra.artifacts ?? []])
	});
}
/** 同 journey：可执行文件由 `runBounded` 前置，这里只给 adb 之后的参数。 */
const adb = (deps, serial, args) => [
	...deps.serverEndpoint !== void 0 ? ["-L", deps.serverEndpoint] : [],
	"-s",
	serial,
	...args
];
/**
* 录屏产物放共享临时目录；perfetto 产物必须落在 `/data/misc/perfetto-traces`：
* 真机 perfetto 往 `/data/local/tmp` 写时被拒（errno 13 / Permission denied），
* 只有 perfetto 自己的 traces 目录可写（实测）。
*/
const PERFETTO_DEVICE_DIR = "/data/misc/perfetto-traces";
function devicePath(token, suffix) {
	return `${suffix === "perfetto-trace" ? PERFETTO_DEVICE_DIR : DEVICE_TMP_DIR}/satellite-${token}.${suffix}`;
}
async function runCommand(context, args, options) {
	const { deps } = context;
	if (deps.exec.signal.aborted) return {
		ok: false,
		status: "cancelled",
		code: "CANCELLED",
		detail: "cancelled before the command started"
	};
	const run = await runBounded({
		sandbox: deps.sandbox,
		subprocess: deps.subprocess
	}, {
		executable: deps.adbPath,
		args,
		cwd: deps.binding.root,
		mode: deps.binding.mode,
		workspaceRoot: deps.binding.workspaceRoot,
		...deps.binding.sessionId !== void 0 ? { sessionId: deps.binding.sessionId } : {},
		timeoutMs: Math.min(options.timeoutMs, deps.operationTimeoutMs),
		outputMaxBytes: options.outputMaxBytes ?? Math.min(deps.outputMaxBytes, 1024 * 1024),
		...options.stdin !== void 0 ? { stdin: options.stdin } : {}
	}, deps.exec.signal);
	if (run.ok && options.effect === true) context.effect.started = true;
	if (!run.ok) return run.failure.kind === "cancelled" ? {
		ok: false,
		status: "cancelled",
		code: "CANCELLED",
		detail: "cancelled"
	} : {
		ok: false,
		status: "blocked",
		detail: run.failure.message
	};
	if (run.result.aborted) return {
		ok: false,
		status: "cancelled",
		code: "CANCELLED",
		detail: "cancelled while the device command ran"
	};
	if (run.result.timedOut) return {
		ok: false,
		status: "failed",
		code: "TIMEOUT",
		detail: `device command exceeded ${options.timeoutMs}ms`
	};
	if (run.result.cleanup === "failed") return {
		ok: false,
		status: "failed",
		code: "CLEANUP_FAILED",
		detail: "device command could not be confirmed terminated"
	};
	return {
		ok: true,
		result: {
			exitCode: run.result.exitCode,
			stdout: run.result.stdout.text,
			stderr: run.result.stderr.text,
			truncated: run.result.stdout.truncated || run.result.stderr.truncated
		}
	};
}
/** 删除设备临时文件；用独立信号，调用被取消时仍然尝试。 */
async function removeDeviceFile(context, path) {
	const { deps, request } = context;
	if (deps.cleanup) return deps.cleanup.remove(path);
	const run = await runBounded({
		sandbox: deps.sandbox,
		subprocess: deps.subprocess
	}, {
		executable: deps.adbPath,
		args: adb(deps, request.serial, [
			"shell",
			"rm",
			"-f",
			path
		]),
		cwd: deps.binding.root,
		mode: deps.binding.mode,
		workspaceRoot: deps.binding.workspaceRoot,
		...deps.binding.sessionId !== void 0 ? { sessionId: deps.binding.sessionId } : {},
		timeoutMs: CAPTURE_CLEANUP_TIMEOUT_MS,
		outputMaxBytes: 16 * 1024
	}, new AbortController().signal);
	return run.ok && run.result.exitCode === 0 && !run.result.aborted && !run.result.timedOut;
}
async function resolveInWorkspace(context, relative) {
	return context.deps.fs.resolve(relative, {
		cwd: context.deps.binding.root,
		signal: context.deps.exec.signal
	});
}
/** 输出的父目录必须已存在：不替调用方建目录，也不让 adb pull 半途失败。 */
async function requireParentDirectory(context, relative) {
	const parent = relative.includes("/") ? relative.slice(0, relative.lastIndexOf("/")) : ".";
	const info = await context.deps.fs.stat(await resolveInWorkspace(context, parent), context.deps.exec.signal);
	if (!info || info.type !== "directory") return `output directory does not exist in the workspace: ${parent}`;
}
/** 二进制产物：核对存在、非空与内容摘要；不做任何文本解码。 */
async function verifyBinaryArtifact(context, relative) {
	const target = await resolveInWorkspace(context, relative);
	const info = await context.deps.fs.stat(target, context.deps.exec.signal);
	if (!info || info.type !== "file") return {
		ok: false,
		detail: `pulled artifact is missing or not a regular file: ${relative}`
	};
	if ((info.size ?? 0) <= 0) return {
		ok: false,
		detail: `pulled artifact is empty: ${relative}`
	};
	try {
		const bytes = await context.deps.fs.readBytes(target, context.deps.exec.signal, ARTIFACT_DIGEST_MAX_BYTES);
		return {
			ok: true,
			evidence: {
				kind: "artifact",
				source: context.deps.fs.processPath(target),
				digest: sha256$1(bytes)
			}
		};
	} catch (error) {
		return {
			ok: false,
			detail: `pulled artifact could not be read back for verification: ${error instanceof Error ? error.message : String(error)}`
		};
	}
}
/** 文本产物：拒绝覆盖既有文件，写回后读回校验，内容不符即失败。 */
async function persistText(context, relative, content) {
	const target = await resolveInWorkspace(context, relative);
	if (await context.deps.fs.stat(target, context.deps.exec.signal)) return {
		ok: false,
		status: "blocked",
		code: "TARGET_CHANGED",
		detail: `output already exists; choose a new path: ${relative}`
	};
	try {
		const { binding, exec } = context.deps;
		await context.deps.fs.writeText(target, content, { kind: "createIfAbsent" }, exec.signal, {
			mode: binding.mode,
			workspaceRoot: binding.workspaceRoot,
			...binding.sessionId !== void 0 ? { sessionId: binding.sessionId } : {}
		});
	} catch (error) {
		return {
			ok: false,
			status: "failed",
			detail: `could not write the capture output: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	let readBack;
	try {
		const bytes = await context.deps.fs.readBytes(target, context.deps.exec.signal, TEXT_ARTIFACT_MAX_BYTES);
		readBack = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch (error) {
		return {
			ok: false,
			status: "failed",
			detail: `capture output could not be read back for verification: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	if (readBack !== content) return {
		ok: false,
		status: "failed",
		detail: "capture output does not match what was written; the artifact is unverified"
	};
	return {
		ok: true,
		evidence: {
			kind: "artifact",
			source: context.deps.fs.processPath(target),
			digest: sha256$1(content)
		}
	};
}
/** 读入已存在的 perfetto 配置：缺失、不是文件或超限都明确不可用。 */
async function readPerfettoConfig(context) {
	const relative = context.request.configPath;
	if (relative === void 0) return {
		ok: false,
		detail: "perfetto requires configPath"
	};
	const target = await resolveInWorkspace(context, relative);
	const info = await context.deps.fs.stat(target, context.deps.exec.signal);
	if (!info || info.type !== "file") return {
		ok: false,
		detail: `perfetto config is not a readable file: ${relative}`
	};
	try {
		const bytes = await context.deps.fs.readBytes(target, context.deps.exec.signal, PERFETTO_CONFIG_MAX_BYTES);
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		if (!/(^|\n)\s*duration_ms\s*:\s*\d+/.test(text)) return {
			ok: false,
			detail: `perfetto config must declare duration_ms (this device's perfetto has no --time-limit): ${relative}`
		};
		return {
			ok: true,
			text
		};
	} catch (error) {
		return {
			ok: false,
			detail: `perfetto config could not be read as bounded UTF-8 text: ${error instanceof Error ? error.message : String(error)}`
		};
	}
}
/**
* 执行一次有界采集。四个动作共享同一套"启动→时窗→停止→拉取→核验→清理"，
* 取消与超时都在同一 finally 中收敛。
*/
async function runCapture(deps, request, now) {
	const startedAt = typeof now === "number" ? now : now.getTime();
	const settleMs = deps.settleMs ?? 3e4;
	const context = {
		deps,
		request,
		settleMs,
		token: `${startedAt.toString(36)}-${randomUUID().slice(0, 8)}`,
		devicePaths: /* @__PURE__ */ new Set(),
		effect: { started: false }
	};
	const artifacts = [];
	if (!isAbsoluteHostPathSyntax(deps.adbPath)) return frozen("blocked", { error: {
		code: "CAPABILITY_UNAVAILABLE",
		message: "adb executable was not resolved to an absolute path"
	} });
	if (request.durationSeconds * 1e3 + settleMs > deps.operationTimeoutMs) return frozen("blocked", { error: {
		code: "CAPABILITY_UNAVAILABLE",
		message: `the requested capture window (${request.durationSeconds}s) plus the ${settleMs}ms settle budget does not fit the ${deps.operationTimeoutMs}ms operation budget`
	} });
	const missingParent = await requireParentDirectory(context, request.output);
	if (missingParent) return frozen("blocked", { error: {
		code: "TARGET_REQUIRED",
		message: missingParent
	} });
	let failure;
	let cleanupFailed = false;
	try {
		switch (request.action) {
			case "logcat":
				failure = await captureLogcat(context, artifacts);
				break;
			case "memory":
				failure = await captureMemory(context, artifacts);
				break;
			case "record":
			case "perfetto":
				failure = await captureRecording(context, artifacts);
				break;
		}
	} finally {
		for (const path of context.devicePaths) if (!await removeDeviceFile(context, path)) cleanupFailed = true;
	}
	const cleanup = cleanupFailed ? "failed" : "completed";
	if (!failure && !cleanupFailed) return frozen("succeeded", {
		evidence: artifacts,
		artifacts,
		cleanup
	});
	if (!failure) return frozen("failed", {
		evidence: artifacts,
		artifacts,
		cleanup,
		error: {
			code: "CLEANUP_FAILED",
			message: "a device temporary file could not be removed"
		}
	});
	if (context.effect.started && (failure.status === "cancelled" || failure.status === "blocked")) {
		const effectNote = `the ${request.action} command already started on the device (on-device effect occurred); the workspace artifact was not produced or verified; device temp cleanup: ${cleanup}; not retried automatically`;
		return failure.status === "cancelled" ? frozen("cancelled", {
			evidence: artifacts,
			artifacts,
			cleanup,
			error: {
				code: "CANCELLED",
				message: `cancelled after start: ${effectNote}`
			}
		}) : frozen("effect-unknown", {
			evidence: artifacts,
			artifacts,
			cleanup,
			error: {
				code: "EFFECT_UNKNOWN",
				message: `${failure.detail}; ${effectNote}`
			}
		});
	}
	if (failure.status === "cancelled") return frozen("cancelled", {
		evidence: artifacts,
		artifacts,
		cleanup
	});
	if (failure.status === "blocked") return frozen("blocked", {
		evidence: artifacts,
		artifacts,
		cleanup,
		error: {
			code: failure.code ?? "CAPABILITY_UNAVAILABLE",
			message: failure.detail
		}
	});
	return frozen("failed", {
		evidence: artifacts,
		artifacts,
		cleanup,
		error: {
			code: cleanupFailed ? "CLEANUP_FAILED" : failure.code ?? "CAPABILITY_UNAVAILABLE",
			message: failure.detail
		}
	});
}
async function captureLogcat(context, artifacts) {
	const { deps, request } = context;
	const filter = [];
	if (request.applicationId !== void 0) {
		const pidof = await runCommand(context, adb(deps, request.serial, [
			"shell",
			"pidof",
			request.applicationId
		]), { timeoutMs: context.settleMs });
		if (!pidof.ok) return pidof;
		if (pidof.result.exitCode !== 0) return {
			status: "failed",
			code: "TARGET_REQUIRED",
			detail: `application is not running, so its log has no pid: ${request.applicationId}`
		};
		const pid = pidof.result.stdout.trim().split(/\s+/u)[0] ?? "";
		if (!/^[0-9]{1,10}$/u.test(pid)) return {
			status: "failed",
			detail: `could not read a valid pid for ${request.applicationId}`
		};
		filter.push("--pid", pid);
	}
	const run = await runCommand(context, adb(deps, request.serial, [
		"logcat",
		"-d",
		"-t",
		String(LOG_DUMP_LINES),
		...filter
	]), {
		timeoutMs: context.settleMs,
		outputMaxBytes: deps.outputMaxBytes
	});
	if (!run.ok) return run;
	if (run.result.truncated) return {
		status: "failed",
		detail: "logcat output was truncated by the output limit; the artifact is incomplete and is not reported as captured"
	};
	const persisted = await persistText(context, request.output, run.result.stdout);
	if (!persisted.ok) return {
		status: persisted.status,
		...persisted.code !== void 0 ? { code: persisted.code } : {},
		detail: persisted.detail
	};
	artifacts.push(persisted.evidence);
}
async function captureMemory(context, artifacts) {
	const { deps, request } = context;
	if (request.applicationId === void 0) return {
		status: "blocked",
		code: "TARGET_REQUIRED",
		detail: "memory capture requires applicationId so the dump stays bounded"
	};
	const run = await runCommand(context, adb(deps, request.serial, [
		"shell",
		"dumpsys",
		"meminfo",
		request.applicationId
	]), {
		timeoutMs: context.settleMs,
		outputMaxBytes: deps.outputMaxBytes
	});
	if (!run.ok) return run;
	if (run.result.truncated) return {
		status: "failed",
		detail: "meminfo output was truncated by the output limit; the artifact is incomplete"
	};
	if (run.result.exitCode !== 0) return {
		status: "failed",
		detail: `dumpsys meminfo exited with ${run.result.exitCode}`
	};
	const persisted = await persistText(context, request.output, run.result.stdout);
	if (!persisted.ok) return {
		status: persisted.status,
		...persisted.code !== void 0 ? { code: persisted.code } : {},
		detail: persisted.detail
	};
	artifacts.push(persisted.evidence);
}
async function captureRecording(context, artifacts) {
	const { deps, request } = context;
	const isPerfetto = request.action === "perfetto";
	const suffix = isPerfetto ? "perfetto-trace" : "mp4";
	const path = devicePath(context.token, suffix);
	let stdin;
	if (isPerfetto) {
		const config = await readPerfettoConfig(context);
		if (!config.ok) return {
			status: "blocked",
			code: "TARGET_REQUIRED",
			detail: config.detail
		};
		stdin = config.text;
	}
	context.devicePaths.add(path);
	deps.cleanup?.own(path);
	const timeoutMs = Math.min(request.durationSeconds * 1e3 + context.settleMs, deps.operationTimeoutMs);
	const args = isPerfetto ? [
		"shell",
		"perfetto",
		"-c",
		"-",
		"--txt",
		"-o",
		path
	] : [
		"shell",
		"screenrecord",
		"--time-limit",
		String(request.durationSeconds),
		path
	];
	const run = await runCommand(context, adb(deps, request.serial, args), {
		timeoutMs,
		...stdin !== void 0 ? { stdin } : {},
		outputMaxBytes: Math.min(deps.outputMaxBytes, 256 * 1024),
		effect: true
	});
	if (!run.ok) return run;
	if (run.result.exitCode !== 0) return {
		status: "failed",
		detail: `${isPerfetto ? "perfetto" : "screenrecord"} exited with ${run.result.exitCode}: ${run.result.stderr.trim().slice(0, 512)}`
	};
	const pull = await runCommand(context, adb(deps, request.serial, [
		"pull",
		path,
		request.output
	]), { timeoutMs: context.settleMs });
	if (!pull.ok) return pull;
	if (pull.result.exitCode !== 0) return {
		status: "failed",
		detail: `could not pull the capture artifact from the device: ${pull.result.stderr.trim().slice(0, 512)}`
	};
	const verified = await verifyBinaryArtifact(context, request.output);
	if (!verified.ok) return {
		status: "failed",
		detail: verified.detail
	};
	artifacts.push(verified.evidence);
}
//#endregion
//#region src/platform/apple.ts
/** POSIX shell 引用：每个参数都作为单引号字符串；内层单引号用 `'\''` 闭合。 */
function quote(text) {
	return `'${text.replaceAll("'", "'\\''")}'`;
}
/** 组装受约束的解析器命令：stdin-v1 为 `env -i <runtime> … - <argv>`，path-entry 为 `env -i <runtime> … <script> <argv>`。 */
function skillScriptCommand(input) {
	if (!input.environmentExecutable) throw new Error("Apple parser invocation requires an environment executable");
	const entry = input.entryPath ? input.runtime === "node" ? [input.entryPath] : [
		"-E",
		"-s",
		input.entryPath
	] : input.runtime === "node" ? ["--input-type=module", "-"] : ["-I", "-"];
	return [
		input.environmentExecutable,
		"-i",
		input.runtimeExecutable,
		...entry,
		...input.args
	].map(quote).join(" ");
}
function createApplePlatform() {
	const platform = {
		id: "apple",
		supported: true,
		gradleWrapperName: "gradlew",
		pathSeparator: "/",
		parserEnvironmentExecutableName: "env",
		parserEnvironmentDescription: "empty (env -i)",
		parserEnvironment: Object.freeze({
			NODE_OPTIONS: "",
			PYTHONPATH: "",
			PYTHONSTARTUP: ""
		}),
		parserRuntimeName: (runtime) => runtime === "node" ? "node" : "python3",
		gradleWrapperPath: (root) => `${root}${root.endsWith("/") ? "" : "/"}gradlew`,
		isAbsoluteHostPath: (path) => path.startsWith("/"),
		skillScriptCommand
	};
	return Object.freeze(platform);
}
//#endregion
//#region src/platform/linux.ts
const LINUX_UNSUPPORTED_REASON = "Linux host execution is not implemented; only the Apple (macOS) host route is supported";
function linuxPlatform() {
	return Object.freeze({
		id: "linux",
		supported: false,
		unsupportedReason: LINUX_UNSUPPORTED_REASON
	});
}
//#endregion
//#region src/platform/windows.ts
const WINDOWS_UNSUPPORTED_REASON = "Windows host execution is not implemented; only the Apple (macOS) host route is supported";
function windowsPlatform() {
	return Object.freeze({
		id: "windows",
		supported: false,
		unsupportedReason: WINDOWS_UNSUPPORTED_REASON
	});
}
//#endregion
//#region src/platform/index.ts
const APPLE_MARKERS = ["/System/Library/CoreServices/SystemVersion.plist", "/usr/bin/sw_vers"];
const LINUX_MARKERS = ["/etc/os-release", "/proc/version"];
function probeError(error, signal) {
	signal.throwIfAborted();
	if (error instanceof Error && error.name === "AbortError") throw error;
	const code = error && typeof error === "object" && "code" in error ? error.code : void 0;
	return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unavailable";
}
async function markerPresent(fs, path, signal) {
	signal.throwIfAborted();
	try {
		const target = await fs.resolve(path, { signal });
		signal.throwIfAborted();
		const info = await fs.stat(target, signal);
		signal.throwIfAborted();
		return info === void 0 ? "missing" : info.type === "file" ? "present" : "unavailable";
	} catch (error) {
		return probeError(error, signal);
	}
}
function unknownPlatform(reason) {
	return Object.freeze({
		id: "unknown",
		supported: false,
		unsupportedReason: reason
	});
}
async function detectHostPlatform(params) {
	const { fs, signal } = params;
	signal.throwIfAborted();
	const terminal = await params.terminalEnvironment(signal);
	signal.throwIfAborted();
	if (terminal.platform === "windows") return windowsPlatform();
	if (terminal.platform !== "posix") return unknownPlatform("unknown terminal family; refusing to guess");
	const apple = await Promise.all(APPLE_MARKERS.map((path) => markerPresent(fs, path, signal)));
	const linux = await Promise.all(LINUX_MARKERS.map((path) => markerPresent(fs, path, signal)));
	signal.throwIfAborted();
	if ([...apple, ...linux].includes("unavailable")) return unknownPlatform("host marker probe unavailable or invalid; refusing to infer absence");
	const applePresent = apple.every((marker) => marker === "present");
	const linuxPresent = linux.some((marker) => marker === "present");
	if (applePresent && linuxPresent) return unknownPlatform("host markers conflict (Apple and Linux markers both present); refusing to guess");
	if (applePresent) return createApplePlatform();
	if (linuxPresent) return linuxPlatform();
	return unknownPlatform("no supported host marker matched; only the Apple (macOS) host route is supported");
}
//#endregion
//#region src/lib/delegated-approval.ts
/**
* Delegated-approval broker (internal; not a model tool, not a Remote method).
*
* Satellite role children run with approval pinned to `never`, so a tool that asks
* the child's own approval service is always rejected without a prompt. This broker
* lets a consumer tool route exactly ONE approval per child tool call to the exact
* live delegating parent, tagged with the parent's open `satellite_node` callId.
*
* - `createDelegatedApprovalBroker()` returns a private issuer and a consumer
*   factory. The node runtime creates one broker per node row (no module-level or
*   cross-bundle singleton), keeps the issuer in its own closure and binds a
*   delegation only during its receipt preparation, keyed by the exact child Agent
*   object. There is no registration by parent id or any model-supplied value.
* - A consumer presents its own canonical tool definition; the broker compares it
*   with what the exact child resolves for that tool name.
* - Only `allowed-once` yields a permit; the permit is bound to that one call,
*   re-validated (delegation, sessions, parent approval service AND its current
*   policy) before every side effect, released when the call ends, and never
*   cached, replayed or returned as a token.
* - The child keeps its own `never` policy and its own fs/sandbox/subprocess/shell
*   services; the parent only answers the question. A delegated call is bound to
*   the original child services and the child's sandbox policy snapshot; no
*   requested mode may be wider than that snapshot.
*
* Trust domain: same-process Host plugins are trusted code. This module keeps the
* issuer private to the node runtime and gives models/clients no entry point; it is
* not an isolation boundary against a malicious in-process plugin.
*/
/** Cordis `ctx.get` returns a fresh traceable proxy; identity is the proxied target. */
const original = (value) => value && (typeof value === "object" || typeof value === "function") ? value[symbols.original] ?? value : value;
const MODE_RANK = {
	"read-only": 0,
	"workspace-write": 1,
	"danger-full-access": 2
};
function readPolicy(scope, session) {
	const service = scope?.get("sandboxPolicy");
	if (!service || typeof service.resolve !== "function") return void 0;
	let value;
	try {
		value = service.resolve({ session });
	} catch {
		return;
	}
	if (!value || typeof value.mode !== "string" || MODE_RANK[value.mode] === void 0 || typeof value.workspaceRoot !== "string" || value.workspaceRoot.length === 0) return void 0;
	const roots = Array.isArray(value.additionalWritableRoots) ? value.additionalWritableRoots.map(String) : [];
	return {
		mode: value.mode,
		workspaceRoot: value.workspaceRoot,
		roots,
		key: JSON.stringify([
			value.mode,
			value.workspaceRoot,
			[...roots].sort()
		])
	};
}
const FS_READS = /* @__PURE__ */ new Set([
	"resolve",
	"processPath",
	"processPathFromHostPath",
	"fileUrl",
	"contains",
	"stat",
	"lstat",
	"readText",
	"streamText",
	"readBytes",
	"readByteRange",
	"listDir",
	"watch"
]);
/**
* One gate per tool call. Non-delegated callers keep their own approval service and
* their services unchanged. A delegated call is bound at creation to the exact
* child's original services and sandbox policy snapshot.
*/
function createCallGate(options) {
	const { consumer, exec, toolName } = options;
	const delegated = consumer !== void 0 && consumer.delegated(exec);
	let permit;
	let denial;
	let released = false;
	const scope = exec.agent?.ctx;
	const bound = /* @__PURE__ */ new Map();
	let snapshot;
	if (delegated) {
		for (const name of options.services) bound.set(name, original(scope?.get(name)));
		snapshot = readPolicy(scope, exec.agent?.session);
	}
	const confined = /* @__PURE__ */ new WeakSet();
	const bindingProblem = () => {
		if (!scope) return "child service scope unavailable";
		for (const [name, value] of bound) {
			if (value === void 0) return `child ${name} service unavailable`;
			if (original(scope.get(name)) !== value) return `child ${name} service replaced`;
		}
		if (!snapshot) return "child sandbox policy unavailable";
		const now = readPolicy(scope, exec.agent?.session);
		if (!now || now.key !== snapshot.key) return "child sandbox policy changed";
	};
	const check = () => {
		if (!delegated) return;
		if (released) throw new Error("delegated approval permit already released");
		if (!permit) throw new Error("delegated call has no parent approval for this side effect");
		permit.check();
		const problem = bindingProblem();
		if (problem) throw new Error(`delegated approval no longer holds: ${problem}`);
	};
	/** Broker-side review: delegation liveness, parent call, sessions, approval service, tool definition. */
	const delegationProblem = () => {
		if (!delegated || !consumer) return void 0;
		return consumer.problem(exec, options.tool(), toolName);
	};
	/** A requested sandbox policy may never be wider than the child's snapshot. */
	const cap = (policy) => {
		if (!delegated) return;
		const limit = snapshot;
		const value = policy;
		if (!value || typeof value !== "object" || typeof value.mode !== "string" || MODE_RANK[value.mode] === void 0) throw new Error("delegated side effect without an explicit sandbox policy");
		if (MODE_RANK[value.mode] > MODE_RANK[limit.mode]) throw new Error(`requested sandbox mode ${value.mode} is wider than the child's current ${limit.mode}`);
		if (value.workspaceRoot !== limit.workspaceRoot) throw new Error("requested sandbox root differs from the child policy");
		if ((Array.isArray(value.additionalWritableRoots) ? value.additionalWritableRoots.map(String) : []).some((root) => !limit.roots.includes(root))) throw new Error("requested writable roots exceed the child policy");
	};
	const policyArg = (args) => [...args].reverse().find((arg) => !!arg && typeof arg === "object" && typeof arg.mode === "string");
	const proxy = (target, method) => new Proxy(target, { get(object, key) {
		const value = Reflect.get(object, key);
		if (typeof value !== "function") return value;
		const fn = value.bind(object);
		return (typeof key === "string" ? method(key, fn) : void 0) ?? fn;
	} });
	const wrapService = (name, service) => {
		switch (name) {
			case "fs": return proxy(service, (key, fn) => FS_READS.has(key) ? void 0 : (...args) => {
				check();
				if (key === "writeText" || key === "editText" || key === "patchText" || key === "deleteFile" || key === "moveFile") cap(policyArg(args));
				return fn(...args);
			});
			case "sandbox": return proxy(service, (key, fn) => key !== "confine" ? void 0 : async (...args) => {
				check();
				cap(args[1]);
				const result = await fn(...args);
				check();
				if (result && typeof result.argv === "object" && result.argv !== null) confined.add(result.argv);
				return result;
			});
			case "subprocess": return proxy(service, (key, fn) => key !== "spawn" && key !== "spawnTerminal" ? void 0 : (...args) => {
				check();
				const argv = args[0]?.argv;
				if (snapshot.mode !== "danger-full-access" && !(typeof argv === "object" && argv !== null && confined.has(argv))) throw new Error(`unconfined process is wider than the child's current ${snapshot.mode} sandbox`);
				return fn(...args);
			});
			case "shell": return proxy(service, (key, fn) => key !== "execute" ? void 0 : (...args) => {
				check();
				cap(args[0]?.sandboxPolicy);
				return fn(...args);
			});
			default: return service;
		}
	};
	const direct = (request) => {
		const own = options.childApproval();
		if (!own || typeof own.request !== "function") return Promise.resolve("unavailable");
		return own.request(request);
	};
	return {
		delegated,
		approval: { async request(request) {
			if (released) return "unavailable";
			if (!delegated) return direct(request);
			const before = bindingProblem();
			if (before) {
				denial = `${before}; nothing ran`;
				return "unavailable";
			}
			const decision = await consumer.request(exec, options.tool(), toolName, request.reason);
			if (decision.kind === "direct") {
				denial = "delegation ended before approval; nothing ran";
				return "unavailable";
			}
			if (decision.kind === "denied") {
				denial = decision.reason;
				return decision.outcome;
			}
			const after = released ? "call ended" : bindingProblem();
			if (after) {
				decision.permit.release();
				denial = `${after} after approval; nothing ran`;
				return "unavailable";
			}
			permit?.release();
			permit = decision.permit;
			return "allowed-once";
		} },
		check,
		adoptSessionGrant(validate) {
			if (!delegated) return;
			if (released) throw new Error("delegated call already released");
			if (permit) throw new Error("delegated call already has an approval");
			let done = false;
			permit = {
				check() {
					if (done) throw new Error("delegated approval permit already released");
					validate();
					const problem = delegationProblem();
					if (problem) throw new Error(`delegated approval no longer holds: ${problem}`);
				},
				release() {
					done = true;
				}
			};
		},
		wrap(services) {
			if (!delegated) return services;
			const out = { ...services };
			for (const [name, value] of Object.entries(out)) if (value && typeof value === "object") out[name] = wrapService(name, value);
			return out;
		},
		get denial() {
			return denial;
		},
		release() {
			released = true;
			permit?.release();
		}
	};
}
const gates = /* @__PURE__ */ new WeakMap();
function attachGate(exec, gate) {
	gates.set(exec, gate);
}
function detachGate(exec) {
	gates.get(exec)?.release();
	gates.delete(exec);
}
function gateOf(exec) {
	return gates.get(exec);
}
/** Approval failure text including the delegated reason when one exists. */
function approvalMessage(exec, outcome) {
	const reason = gates.get(exec)?.denial;
	return reason ? `approval ${outcome}: ${reason}` : `approval ${outcome}`;
}
//#endregion
//#region src/android/lib/execution/cleanup.ts
/**
* Bounded device-cleanup capability for one journey/capture call.
*
* Cleanup must still run after cancellation or after a delegated permit stopped
* holding (the gated services then refuse every new side effect). It therefore uses
* the caller's own sandbox/subprocess, but exposes ONLY:
*
* - `own(path)`: register a device temp path this call itself generated (fixed
*   `satellite-<token>.<suffix>` shape under the two known temp directories);
* - `remove(path)`: run exactly `adb -s <serial> shell rm -f <path>` for a registered
*   path, at most once per path (consumed before running, even if it fails), with its own bounded signal and the call's policy.
*
* No arbitrary argv, no pull, no other device action and no other serial. It does not
* widen the sandbox: the policy is the call's bound (already capped) policy.
*/
const DEVICE_CLEANUP_TIMEOUT_MS = 5e3;
/** Only paths this module family generates: `<dir>/satellite-<token>.<suffix>`. */
const OWNED_PATH = /^(?:\/data\/local\/tmp|\/data\/misc\/perfetto-traces)\/satellite-[A-Za-z0-9-]+\.(?:png|xml|mp4|perfetto-trace)$/u;
function createDeviceCleanup(options) {
	const owned = /* @__PURE__ */ new Set();
	const { runner, adbPath, serial, binding, serverEndpoint } = options;
	return {
		own(path) {
			if (!OWNED_PATH.test(path)) throw new Error(`refusing to register a non-owned device path for cleanup: ${path}`);
			owned.add(path);
		},
		async remove(path) {
			if (!owned.delete(path)) return false;
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 6e3);
			try {
				const run = await runBounded(runner, {
					executable: adbPath,
					args: [
						...serverEndpoint !== void 0 ? ["-L", serverEndpoint] : [],
						"-s",
						serial,
						"shell",
						"rm",
						"-f",
						path
					],
					cwd: binding.root,
					mode: binding.mode,
					workspaceRoot: binding.workspaceRoot,
					...binding.sessionId !== void 0 ? { sessionId: binding.sessionId } : {},
					timeoutMs: DEVICE_CLEANUP_TIMEOUT_MS,
					outputMaxBytes: 16 * 1024
				}, controller.signal);
				return run.ok && run.result.exitCode === 0 && !run.result.aborted && !run.result.timedOut;
			} catch {
				return false;
			} finally {
				clearTimeout(timer);
			}
		}
	};
}
//#endregion
//#region src/android/lib/execution/tools.ts
/**
* Android 本地执行工具：项目事实、构建/测试。
*
* 装配形态与既有工具一致：一个注册函数、按调用作用域取服务、真实宿主批准、
* 批准后重读策略与目标。这里只暴露结构化动作，不提供任意 shell 入口。
*
* 边界（当前实现边界，与剩余规格 §4–§5 一致；依据规格与代码得出）：
* - 设备/模拟器/UI 采集在后续单元注册；本模块不假装它们已经可用；
* - 不提供跨进程设备排他，也不承诺宿主崩溃后的恢复；
* - 进程内资源由当前会话/组件作用域持有，并在卸载时等待清理。
*/
const JOURNEY_TOOL = "satellite_android_journey";
const CAPTURE_TOOL = "satellite_android_capture";
const PROJECT_TOOL = "satellite_android_project";
const BUILD_TOOL = "satellite_android_build";
const SERVICE_NAMES = [
	"fs",
	"sandbox",
	"subprocess",
	"sandboxPolicy",
	"approval"
];
/** 默认上限：单操作 10 分钟、每流 256KiB。 */
const DEFAULT_OPERATION_TIMEOUT_MS = 600 * 1e3;
const DEFAULT_OUTPUT_MAX_BYTES = 256 * 1024;
const DISCOVERY_TIMEOUT_MS = 12e4;
const VERSION_TIMEOUT_MS = 15e3;
/** Execution services a delegated call binds by original identity (shell is unused here). */
const GATED_SERVICES = [
	"fs",
	"sandbox",
	"subprocess",
	"sandboxPolicy"
];
const toolOutput = {
	schema: {
		type: "object",
		additionalProperties: true,
		properties: { status: {
			type: "string",
			required: true
		} }
	},
	render: (_args, value) => [{
		type: "text",
		text: JSON.stringify(value)
	}]
};
const json = (value) => JSON.parse(JSON.stringify(value));
function servicesFor(root, exec) {
	const scoped = scopedServices(root, exec, SERVICE_NAMES);
	if (!scoped.ok) return blocked("services", scoped.code, scoped.message);
	const own = scoped.services;
	const gate = gateOf(exec);
	const cleanupRunner = {
		sandbox: own.sandbox,
		subprocess: own.subprocess
	};
	if (!gate) return {
		...own,
		cleanupRunner
	};
	const wrapped = gate.wrap({
		fs: own.fs,
		sandbox: own.sandbox,
		subprocess: own.subprocess
	});
	return {
		...own,
		...wrapped,
		approval: gate.approval,
		cleanupRunner
	};
}
function isOutcome(value) {
	return typeof value.status === "string";
}
/** 集中式宿主平台检测：只在调用作用域取服务，AbortError 原样传播。 */
async function resolveHostPlatform(services, exec) {
	try {
		return await detectHostPlatform({
			fs: {
				resolve: (path, options) => services.fs.resolve(path, options),
				stat: (target, signal) => services.fs.stat(target, signal)
			},
			terminalEnvironment: (signal) => services.subprocess.terminalEnvironment(signal),
			signal: exec.signal
		});
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") throw error;
		return blocked("platform", "CAPABILITY_UNAVAILABLE", error instanceof Error ? error.message : String(error));
	}
}
/** 动态执行统一门：只有具备实现的宿主继续；unsupported 在批准与 spawn 之前失败关闭。 */
async function requireSupportedPlatform(services, exec, action) {
	const platform = await resolveHostPlatform(services, exec);
	if (isOutcome(platform)) return {
		ok: false,
		outcome: platform
	};
	if (!platform.supported) return {
		ok: false,
		outcome: blocked(action, "CAPABILITY_UNAVAILABLE", `the local Android route requires a supported host platform: ${platform.unsupportedReason}`)
	};
	return {
		ok: true,
		platform
	};
}
/**
* 绑定本次调用的项目根与有效策略。
* 根来自不可变会话 cwd（不是模型给的路径），且必须能在执行世界里往返映射。
*/
/**
* 绑定本次调用要操作的工程根。
*
* - 缺省：会话的不可变工作目录。
* - 相对路径：会话工作区内的子目录。
* - 绝对路径：允许工作区之外的工程；此时 `external: true`，写/执行类动作
*   必须逐次取得宿主批准，仅给本次 workspace-write 进程添加该工程的可写根。
*/
async function bindProject(services, exec, projectPath) {
	const hostRoot = (exec.agent?.session)?.header?.cwd;
	if (typeof hostRoot !== "string" || hostRoot.length === 0) return blocked("project", "TARGET_REQUIRED", "session working directory is unavailable");
	const fs = services.fs;
	const sessionTarget = await fs.resolve(hostRoot, { signal: exec.signal });
	if ((await fs.stat(sessionTarget, exec.signal))?.type !== "directory") return blocked("project", "TARGET_REQUIRED", "session root is not a readable directory");
	let rootPath = fs.processPath(sessionTarget);
	let external = false;
	if (projectPath !== void 0) {
		const absolute = isAbsoluteHostPathSyntax(projectPath);
		if (!absolute && typeof fs.processPathFromHostPath === "function") {
			const mapped = fs.processPathFromHostPath(hostRoot);
			if (!mapped) return blocked("project", "CAPABILITY_UNAVAILABLE", "session root is not visible in this execution world");
			const sessionMapped = await fs.resolve(mapped, { signal: exec.signal });
			if ((await fs.stat(sessionMapped, exec.signal))?.type !== "directory") return blocked("project", "TARGET_REQUIRED", "session root is not a readable directory");
			rootPath = fs.processPath(sessionMapped);
		}
		const target = await fs.resolve(projectPath, absolute ? { signal: exec.signal } : {
			cwd: rootPath,
			signal: exec.signal
		});
		const info = await fs.stat(target, exec.signal);
		if (!info) return blocked("project", "TARGET_REQUIRED", `project directory not found: ${projectPath}`);
		if (info.type !== "directory") return blocked("project", "ARGUMENT_INVALID", `project path is not a directory: ${projectPath}`);
		external = !fs.contains(sessionTarget, target);
		rootPath = fs.processPath(target);
	}
	const policy = resolvePolicy(services.sandboxPolicy, exec.agent?.session);
	if (!policy) return blocked("project", "CAPABILITY_UNAVAILABLE", "session sandbox policy is unavailable");
	return {
		root: rootPath,
		fs,
		mode: policy.mode,
		workspaceRoot: policy.workspaceRoot,
		...policy.sessionId !== void 0 ? { sessionId: policy.sessionId } : {},
		external,
		requestedPath: projectPath ?? hostRoot,
		sessionRoot: fs.processPath(sessionTarget),
		...policy.additionalWritableRoots !== void 0 ? { additionalWritableRoots: policy.additionalWritableRoots } : {}
	};
}
/** Read-only: name what cannot happen and leave the missing evidence as the result. */
const READ_ONLY_EXECUTION_MESSAGE = "Gradle writes project metadata; a read-only child/session cannot execute it. Nothing ran, so no build fact or evidence can be produced from this call; report the evidence gap instead of an execution.";
/**
* Delegated child that cannot run the call itself. Registration visibility does
* not prove the handback tool's guard or admission will accept a request (the
* same node call allows only one, and the tool may reject it), so this only
* offers a conditional attempt and leaves the outcome to the tool's actual
* result; it never claims the request is staged or guaranteed.
*
* Observations belong to the caller that discovered them, so a later build can
* use only the parent's own observation. A build/test call therefore must not be
* replayed under the parent; the parent has to discover-build again.
*/
function delegatedHandback(action) {
	if (action !== "project.discover-build") return " Nothing ran. This build/test call cannot be handed back unchanged: an observation belongs to the caller that discovered it, so the parent cannot use this call's observationId. If the parent should proceed, it must run its own satellite_android_project discover-build as a new operation for this project (not a replay of this build), then build/test with the parent-owned observation. Only a discover-build may be requested as-is; if this scope actually provides satellite_parent_request, that attempt's actual return decides whether anything is staged, and the parent may decline. Otherwise report this exact call as a pending item. No child policy was changed.";
	return " Nothing ran. Only discover-build can be handed back unchanged. If this scope actually provides satellite_parent_request, you may try staging exactly one satellite_android_project discover-build call with this call's identical arguments; that tool's actual return decides whether the request is accepted or rejected (a visible registration does not guarantee it), and the parent runs it only if it accepts, in its own scope and under its own approval, and may decline. Otherwise report this exact call as a pending item. A later parent build must use the parent-owned observation. No child policy was changed.";
}
function escalationGate(binding, action, request, exec) {
	const wants = request.sandboxPermissions !== void 0 || request.justification !== void 0;
	if (!binding.external) {
		if (wants) return {
			ok: false,
			outcome: blocked(action, "ARGUMENT_INVALID", "sandboxPermissions is only meaningful for a project outside the session workspace")
		};
		return { ok: true };
	}
	const delegated = gateOf(exec)?.delegated;
	if (binding.mode === "read-only") return {
		ok: false,
		outcome: blocked(action, "PATH_DENIED", READ_ONLY_EXECUTION_MESSAGE)
	};
	if (delegated && !(binding.additionalWritableRoots ?? []).includes(binding.root)) return {
		ok: false,
		outcome: blocked(action, "PATH_DENIED", `the external project exceeds the delegated child writable roots.${delegatedHandback(action)}`)
	};
	if (request.sandboxPermissions !== void 0 && !["workspace-write", "danger-full-access"].includes(request.sandboxPermissions)) return {
		ok: false,
		outcome: blocked(action, "ARGUMENT_INVALID", "sandboxPermissions must be workspace-write (legacy danger-full-access is accepted but never removes confinement)")
	};
	const justification = request.justification?.replace(/\s+/gu, " ").trim() ?? "execute this explicitly selected external project";
	if (!justification) return {
		ok: false,
		outcome: blocked(action, "ARGUMENT_INVALID", "justification must not be empty")
	};
	return {
		ok: true,
		escalation: { justification: justification.slice(0, 2e3) }
	};
}
var ProjectBoundaryError = class extends Error {
	result;
	constructor(result) {
		super(result.error?.message);
		this.result = result;
		this.name = "ProjectBoundaryError";
	}
};
/** The actual entry chain is approval -> confine(await) -> beforeSpawn -> spawn.
* Both approval and confinement can yield while policy or a project alias changes.
* Keep the check local to Gradle's execution seam; do not mutate a standing policy.
*/
async function checkProjectExecution(services, binding, exec) {
	const checkPolicy = () => {
		const now = resolvePolicy(services.sandboxPolicy, exec.agent?.session);
		if (!now || policyKey(now) !== policyKey(binding)) throw new ProjectBoundaryError(blocked("project", "POLICY_CHANGED", "session policy or writable roots changed; retry required"));
	};
	checkPolicy();
	const target = await binding.fs.resolve(binding.requestedPath, {
		cwd: binding.sessionRoot,
		signal: exec.signal
	});
	if ((await binding.fs.stat(target, exec.signal))?.type !== "directory" || binding.fs.processPath(target) !== binding.root) throw new ProjectBoundaryError(blocked("project", "TARGET_CHANGED", "project canonical directory changed; retry required"));
	if (binding.external) for (const path of [binding.root, binding.workspaceRoot]) {
		if (binding.fs.processPathFromHostPath?.(path) !== path) throw new ProjectBoundaryError(blocked("project", "CAPABILITY_UNAVAILABLE", `host/shared canonical mapping unavailable: ${path}`));
		const current = await binding.fs.resolve(path, { signal: exec.signal });
		if ((await binding.fs.stat(current, exec.signal))?.type !== "directory" || binding.fs.processPath(current) !== path) throw new ProjectBoundaryError(blocked("project", "TARGET_CHANGED", `canonical directory changed: ${path}`));
	}
	checkPolicy();
}
function gradleEnvironment(binding, platform, config) {
	return {
		GRADLE_USER_HOME: [
			binding.workspaceRoot,
			".satellite",
			"gradle-user-home"
		].join(platform.pathSeparator),
		ANDROID_USER_HOME: [
			binding.workspaceRoot,
			".satellite",
			"android-user-home"
		].join(platform.pathSeparator),
		...binding.external ? { GRADLE_OPTS: withDaemonDisabled(process.env.GRADLE_OPTS) } : {},
		...config.javaHome ? { JAVA_HOME: config.javaHome } : {}
	};
}
function gradleScope(binding) {
	return {
		mode: binding.external ? "workspace-write" : binding.mode,
		workspaceRoot: binding.workspaceRoot,
		...binding.external ? { additionalWritableRoots: [binding.root] } : {},
		...binding.sessionId !== void 0 ? { sessionId: binding.sessionId } : {}
	};
}
function describeGradleScope(binding, platform, config, escalation) {
	return ` This process only: file sandbox ${binding.external ? "workspace-write" : binding.mode}, workspace ${binding.workspaceRoot}, additional writable roots ${JSON.stringify(binding.external ? [binding.root] : [])}; caches ${JSON.stringify(gradleEnvironment(binding, platform, config))}. Gradle executes arbitrary project build scripts; file confinement does not isolate network or device effects. No standing policy or profile change.` + (escalation ? ` Justification: ${escalation.justification}.` : "");
}
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
/** Re-read the execution world at approval boundaries, including covered discovery. */
async function recheckPlatform(services, exec, action, expected) {
	const current = await requireSupportedPlatform(services, exec, action);
	if (!current.ok) return current.outcome;
	if (current.platform.id !== expected.id) return blocked(action, "CAPABILITY_UNAVAILABLE", "host platform changed during approval; retry required");
}
/**
* 根会话当前有效审批策略。只有确认为 ask 才允许复用；确认非 ask（例如
* never）时整个根会话的 grant 都要作废；退化为纯 `request` 的适配器没有
* 可读策略面，沿用批准结果。
*/
function grantPolicyState(approval, session) {
	if (!approval) return "unknown";
	const service = approval;
	if (typeof service.overrideOf === "function") {
		if (session === void 0) return "unknown";
		try {
			const policy = service.overrideOf(session) ?? service.config?.policy;
			if (policy === "ask") return "ask";
			return typeof policy === "string" ? "non-ask" : "unknown";
		} catch {
			return "unknown";
		}
	}
	if (service.config !== void 0) {
		if (service.config.policy === "ask") return "ask";
		return typeof service.config.policy === "string" ? "non-ask" : "unknown";
	}
	return "ask";
}
/** 首次批准文案必须说明会话内同类动作不再询问。 */
function reuseReason(reuse) {
	return reuse.target === void 0 ? ` Approving also covers later ${reuse.actionType} actions in this session; they will not ask again.` : ` Approving also covers later ${reuse.actionType} actions on this target for the rest of this session; they will not ask again.`;
}
/**
* 真实批准：只有 allowed-once 继续；其余结果如实映射到错误码。
*
* 设备类动作额外带 `grantRequest`：根会话内同一“平台 × adb world × 动作类型 ×
* 目标”只批准一次。命中时不再向父会话请求；委派调用改走 gate 的会话许可，
* 该许可在每次副作用前复核 grant 与根会话策略。
*/
async function askApproval(services, exec, toolName, platform, reason, grantRequest) {
	const before = await recheckPlatform(services, exec, toolName, platform);
	if (before) return before;
	if (!exec.agent) return blocked(toolName, "APPROVAL_UNAVAILABLE", "tool call has no agent to route approval through");
	const grant = grantRequest === void 0 ? void 0 : (() => {
		const root = rootSessionOf(exec, grantRequest.grants.sessions());
		const key = approvalGrantKey({
			rootSession: root.id,
			platformId: platform.id,
			world: grantRequest.reuse.world,
			actionType: grantRequest.reuse.actionType,
			...grantRequest.reuse.target !== void 0 ? { target: grantRequest.reuse.target } : {}
		});
		const policyState = () => grantPolicyState(grantRequest.grants.approval(), root.session);
		return {
			store: grantRequest.grants.store,
			root,
			key,
			policyState
		};
	})();
	if (grant !== void 0) {
		const policy = grant.policyState();
		if (policy === "ask" && grant.store.has(grant.root.id, grant.key)) {
			gateOf(exec)?.adoptSessionGrant(() => {
				if (!grant.store.has(grant.root.id, grant.key)) throw new Error("session approval grant no longer holds");
				if (grant.policyState() !== "ask") throw new Error("session approval policy no longer allows reuse");
			});
			return;
		}
		if (policy === "non-ask") grant.store.clearSession(grant.root.id);
		else if (policy === "unknown") grant.store.forget(grant.root.id, grant.key);
	}
	let granted;
	try {
		granted = await services.approval.request({
			agent: exec.agent,
			toolName,
			...exec.callId !== void 0 ? { callId: exec.callId } : {},
			reason: `Host platform: ${platform.id}. ${reason}${grantRequest === void 0 ? "" : reuseReason(grantRequest.reuse)}`,
			signal: exec.signal
		});
	} catch (error) {
		return blocked(toolName, "APPROVAL_UNAVAILABLE", error instanceof Error ? error.message : String(error));
	}
	exec.signal.throwIfAborted();
	if (granted === "allowed-once") {
		const after = await recheckPlatform(services, exec, toolName, platform);
		if (after) return after;
		if (grant !== void 0 && grant.policyState() === "ask") grant.store.add(grant.root.id, grant.key);
		return;
	}
	if (granted === "cancelled") return cancelled(toolName, "not-needed");
	return blocked(toolName, granted === "unavailable" ? "APPROVAL_UNAVAILABLE" : "APPROVAL_REJECTED", approvalMessage(exec, granted));
}
/** 运行结果到结果码的统一映射；清理失败与效果未知都不伪装成成功。 */
function mapRun(action, run, evidence) {
	if (!run.ok) {
		if (run.failure.kind === "cancelled") return cancelled(action, "not-needed");
		return blocked(action, "CAPABILITY_UNAVAILABLE", run.failure.message ?? "execution unavailable");
	}
	const { result } = run;
	const withEvidence = [...evidence, {
		kind: "process",
		source: action,
		digest: sha256(JSON.stringify({
			exitCode: result.exitCode,
			stdout: result.stdout.text
		}))
	}];
	if (result.aborted || result.timedOut) {
		const code = result.aborted ? "CANCELLED" : "TIMEOUT";
		const cleanup = result.cleanup === "completed" ? "completed" : "failed";
		if (result.failureDetail !== void 0) return effectUnknown(action, "EFFECT_UNKNOWN", `${result.failureDetail}; the process was terminated but its effects are unconfirmed`);
		return outcome(result.aborted ? "cancelled" : "failed", action, {
			evidence: withEvidence,
			cleanup,
			error: {
				code,
				message: result.aborted ? "operation cancelled" : "operation exceeded its deadline"
			}
		});
	}
	return { result };
}
/** grant 表与根会话策略面都属于当前 Android 执行实例，不在模块级共享。 */
function createApprovalGrants(ctx) {
	const read = (name) => {
		try {
			return ctx.get(name);
		} catch {
			return;
		}
	};
	return {
		store: createSessionGrantStore(),
		sessions: () => read("sessions"),
		approval: () => read("approval")
	};
}
/** 根会话结束即失效；插件卸载由闭包销毁，这里再做一次显式清理。 */
function clearGrantsOnSessionDisposed(ctx, store) {
	if (typeof ctx.on !== "function") return void 0;
	try {
		return ctx.on("session/disposed", (session) => {
			const id = session?.header?.id;
			if (typeof id === "string") store.clearSession(id);
		});
	} catch {
		return;
	}
}
/**
* 策略切到非 ask 时立即撤销该会话的整组 grant；查询时的复判仍然保留，
* 因为事件面不可用、乱序或会话日志被回放时不能只依赖监听。
*/
function clearGrantsOnPolicyChange(ctx, store) {
	if (typeof ctx.on !== "function") return void 0;
	try {
		return ctx.on("session/event", (session, event) => {
			const typed = event;
			if (typed?.type !== "approval/policy" || typed.data?.policy === "ask") return;
			const id = session?.header?.id;
			if (typeof id === "string") store.clearSession(id);
		});
	} catch {
		return;
	}
}
/**
* 注册六个执行工具。
*
* 配置按**每次调用**读取（`getConfig`），因为 `execution` 是 volatile 设置：
* 设置页保存后不重启也应生效。工具是否可见不再依赖机器路径；
* 未启用或缺路径时每次调用都失败关闭，不会有任何副作用。
*/
function registerAndroidExecutionTools(ctx, getConfig, consumerOf = () => void 0) {
	const observations = createObservationStore(() => Date.now(), () => randomUUID());
	const deviceObservations = createDeviceObservationStore(() => Date.now(), () => randomUUID());
	const deviceLock = createDeviceLock();
	const deviceTargets = createDeviceTargetMemory();
	const ownedResources = createOwnedResources();
	const ownerScopes = /* @__PURE__ */ new Set();
	const grants = createApprovalGrants(ctx);
	const offSession = clearGrantsOnSessionDisposed(ctx, grants.store);
	const offPolicy = clearGrantsOnPolicyChange(ctx, grants.store);
	const authorTool = defineTool;
	const register = (spec) => {
		let definition;
		const run = spec.execute;
		definition = authorTool({
			...spec,
			async execute(args, nativeExec) {
				const exec = nativeExec;
				const gate = createCallGate({
					consumer: consumerOf(),
					exec,
					tool: () => definition,
					toolName: spec.name,
					childApproval: () => (exec.agent?.ctx ?? ctx).get("approval"),
					services: GATED_SERVICES
				});
				if (gate.delegated && args && (args.sandboxPermissions !== void 0 || args.justification !== void 0)) {
					gate.release();
					return json(blocked(spec.name, "CAPABILITY_UNAVAILABLE", "a delegated role cannot request sandboxPermissions/escalation; its sandbox is capped at the child policy. Nothing ran."));
				}
				attachGate(exec, gate);
				try {
					return await run.call(spec, args, nativeExec);
				} finally {
					detachGate(exec);
				}
			}
		});
		return ctx.tools.register(definition);
	};
	const disposers = [
		register(createProjectTool(ctx, getConfig, observations)),
		register(createBuildTool(ctx, getConfig, observations)),
		register(createDeviceTool(ctx, getConfig, deviceObservations, deviceLock, deviceTargets, grants)),
		register(createEmulatorTool(ctx, getConfig, ownedResources, ownerScopes, grants)),
		register(createJourneyTool(ctx, getConfig, deviceObservations, deviceLock, grants)),
		register(createCaptureTool(ctx, getConfig, deviceObservations, deviceLock, grants))
	];
	ctx.effect(() => async () => {
		await ownedResources.closeAll();
	});
	return () => {
		for (const dispose of disposers.reverse()) dispose();
		offSession?.();
		offPolicy?.();
		grants.store.clear();
	};
}
/**
* 工程路径：相对路径按会话工作区解析；绝对路径允许工作区之外的工程
* （其写/执行动作另需逐次升级批准）。
*/
function requireProjectPath(value, where) {
	if (typeof value !== "string" || value.length === 0) throw new ArgumentError(`${where} must be a non-empty string`);
	if (value.length > 2048) throw new ArgumentError(`${where} must be at most 2048 characters`);
	if (isAbsoluteHostPathSyntax(value)) return value;
	return requireRelativePath(value, where);
}
/** 追加而不是覆盖：使用者自己的 GRADLE_OPTS 必须保留。 */
function withDaemonDisabled(existing) {
	const base = typeof existing === "string" ? existing.trim() : "";
	return base.length === 0 ? "-Dorg.gradle.daemon=false" : `${base} -Dorg.gradle.daemon=false`;
}
/** 统一的执行门：未启用或缺所需路径时给出可行动的失败，而不是静默跳过。 */
function executionGate(config, action, needs) {
	if (!config.enabled) return blocked(action, "CAPABILITY_UNAVAILABLE", "Android execution is not enabled for this row: set execution.enabled in the Satellite Android settings");
	if (needs === "cli" && !config.androidCli) return blocked(action, "CAPABILITY_UNAVAILABLE", "androidCli is not configured: set the Android CLI path in the Satellite Android settings");
	if (needs === "adb" && !config.adbPath) return blocked(action, "CAPABILITY_UNAVAILABLE", "adbPath is not configured: set the adb path in the Satellite Android settings");
	if (needs === "emulator" && !config.emulatorPath) return blocked(action, "CAPABILITY_UNAVAILABLE", "emulatorPath is not configured: set the emulator path in the Satellite Android settings");
}
function ensureOwnerScope(ctx, exec, ownedResources, ownerScopes) {
	const ownerId = exec.agent?.id ?? "unknown";
	if (ownerScopes.has(ownerId)) return { ok: true };
	const scope = exec.agent?.ctx ?? ctx;
	if (typeof scope.effect !== "function") return {
		ok: false,
		message: "no registerable effect on the caller scope; refusing to start a retained process"
	};
	try {
		scope.effect(() => async () => {
			await ownedResources.closeOwner(ownerId);
		});
	} catch (error) {
		return {
			ok: false,
			message: error instanceof Error ? error.message : String(error)
		};
	}
	ownerScopes.add(ownerId);
	return { ok: true };
}
/** 模拟器动作的复用目标：serial 优先；owned 分支在该会话内解析为真实 serial。 */
function emulatorApprovalTarget(request, ownedResources, exec) {
	if (request.serial !== void 0) return request.serial;
	if (request.ownedResourceId !== void 0) return ownedResources.get(request.ownedResourceId, exec.agent?.id ?? "unknown")?.serial ?? request.ownedResourceId;
	return request.avd;
}
function createEmulatorTool(ctx, getConfig, ownedResources, ownerScopes, grants) {
	return {
		name: EMULATOR_TOOL,
		description: "Manage one explicitly named Android emulator (AVD). list, start, stop, delete and create each ask host approval once per session and target; the approved grant is reused for the same action type and target for the rest of that session (a delegated role asks its delegating parent session for the first approval). Only start keeps a process running: it becomes owned by this agent scope and is stopped on explicit stop, agent exit or plugin unload. Nothing is downloaded.",
		parameters: {
			action: {
				type: "string",
				enum: [
					"list",
					"start",
					"stop",
					"delete",
					"create"
				],
				required: true,
				description: "list: configured AVD names. start: boot one AVD and transfer it to this session. stop: stop an owned instance or, with serial, an observed one. delete: remove an AVD. create: create from an already installed system image."
			},
			avd: {
				type: "string",
				description: "AVD name for start/delete/create."
			},
			ownedResourceId: {
				type: "string",
				description: "stop only: id returned by start in this session."
			},
			serial: {
				type: "string",
				description: "stop only: exact emulator serial; this branch does not claim ownership."
			},
			installedSystemImage: {
				type: "string",
				description: "create only: already installed SDK package id, for example \"system-images;android-34;google_apis;x86_64\"."
			},
			deviceProfile: {
				type: "string",
				description: "create only: device profile id, for example \"pixel_6\"."
			},
			startupTimeoutMs: {
				type: "integer",
				description: "start only: boot deadline in milliseconds (10000-1800000)."
			}
		},
		output: toolOutput,
		isConcurrencySafe: () => false,
		async execute(args, nativeExec) {
			const exec = nativeExec;
			try {
				const config = getConfig();
				const gate = executionGate(config, "emulator", "emulator");
				if (gate) return json(gate);
				const request = parseEmulatorRequest(args);
				const services = servicesFor(ctx, exec);
				if (isOutcome(services)) return json(services);
				const binding = await bindProject(services, exec);
				if (isOutcome(binding)) return json(binding);
				if (!config.adbPath) return json(blocked("emulator", "CAPABILITY_UNAVAILABLE", "adbPath is not configured: set the adb path in the Satellite Android settings"));
				const deps = {
					services: {
						sandbox: services.sandbox,
						subprocess: services.subprocess,
						approval: services.approval
					},
					binding: {
						root: binding.root,
						mode: binding.mode,
						workspaceRoot: binding.workspaceRoot,
						...binding.sessionId !== void 0 ? { sessionId: binding.sessionId } : {}
					},
					exec,
					confineStart: gateOf(exec)?.delegated === true,
					config: {
						emulatorPath: config.emulatorPath,
						...config.avdmanagerPath !== void 0 ? { avdmanagerPath: config.avdmanagerPath } : {},
						adbPath: config.adbPath,
						operationTimeoutMs: config.operationTimeoutMs,
						outputMaxBytes: config.outputMaxBytes,
						...config.bootPollIntervalMs !== void 0 ? { bootPollIntervalMs: config.bootPollIntervalMs } : {}
					}
				};
				const hostPlatform = await requireSupportedPlatform(services, exec, "emulator");
				if (!hostPlatform.ok) return json(hostPlatform.outcome);
				const approvalTarget = emulatorApprovalTarget(request, ownedResources, exec);
				const approved = await askApproval(services, exec, EMULATOR_TOOL, hostPlatform.platform, describeEmulatorPlan(request), {
					grants,
					reuse: {
						actionType: `emulator.${request.action}`,
						...approvalTarget !== void 0 ? { target: approvalTarget } : {},
						world: adbWorld(config)
					}
				});
				if (approved) return json(approved);
				const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session);
				if (!after || policyKey(after) !== policyKey(binding)) return json(blocked(`emulator.${request.action}`, "POLICY_CHANGED", "session policy changed after approval; retry required"));
				if (request.action === "stop" && request.ownedResourceId !== void 0) {
					const owned = ownedResources.get(request.ownedResourceId, exec.agent?.id ?? "unknown");
					if (!owned) return json(blocked("emulator.stop", "TARGET_REQUIRED", "no such owned emulator instance in this session; an external instance needs the serial branch and its own approval"));
					const cleanup = await ownedResources.close(owned.id);
					return json({
						status: cleanup === "completed" ? "succeeded" : "failed",
						action: "emulator.stop",
						evidence: [{
							kind: "avd",
							source: `${owned.avd} (${owned.serial})`
						}],
						cleanup,
						...cleanup === "completed" ? {} : { error: {
							code: "CLEANUP_FAILED",
							message: "the emulator did not report exit before the cleanup deadline"
						} }
					});
				}
				if (request.action === "start") {
					const ownerScope = ensureOwnerScope(ctx, exec, ownedResources, ownerScopes);
					if (!ownerScope.ok) return json(blocked("emulator.start", "CAPABILITY_UNAVAILABLE", ownerScope.message));
					const started = await startEmulator(deps, request, ownedResources, (resource) => ownedResources.adopt(resource));
					if (!started.ok) return json(started.outcome);
					return json({
						status: "succeeded",
						action: "emulator.start",
						evidence: [{
							kind: "avd",
							source: `${started.result.avd} (${started.result.serial})`
						}],
						cleanup: "retained-owned",
						ownedResourceId: started.result.ownedResourceId,
						serial: started.result.serial
					});
				}
				return json(await runBoundedEmulatorAction(deps, request));
			} catch (error) {
				if (error instanceof ArgumentError) return json(blocked("emulator", "ARGUMENT_INVALID", error.message));
				throw error;
			}
		}
	};
}
function deviceDepsFor(services, binding, exec, config) {
	return deviceDeps(services, binding, exec, config);
}
function deviceDeps(services, binding, exec, config) {
	if (!config.adbPath) return blocked("device", "CAPABILITY_UNAVAILABLE", "adb executable is not configured (adbPath)");
	return {
		services: {
			sandbox: services.sandbox,
			subprocess: services.subprocess,
			approval: services.approval,
			sandboxPolicy: services.sandboxPolicy
		},
		binding: {
			root: binding.root,
			mode: binding.mode,
			workspaceRoot: binding.workspaceRoot,
			...binding.sessionId !== void 0 ? { sessionId: binding.sessionId } : {}
		},
		exec,
		config: {
			adbPath: config.adbPath,
			...config.serverEndpoint !== void 0 ? { serverEndpoint: config.serverEndpoint } : {},
			operationTimeoutMs: config.operationTimeoutMs,
			outputMaxBytes: config.outputMaxBytes
		}
	};
}
/** 截图的 target 解析：显式观测绝不回退；没有观测时才做一次有界的自动发现/选择。 */
async function resolveScreenshotTarget(deps, observations, targets, exec, config, request) {
	if (request.observationId !== void 0) {
		const peeked = observations.getFor(request.observationId, exec.agent?.id ?? "unknown");
		if (!peeked.ok) return {
			ok: false,
			outcome: blocked("device.screenshot", peeked.code, peeked.message)
		};
		if (request.serial !== void 0 && request.serial !== peeked.observation.identity.serial) return {
			ok: false,
			outcome: blocked("device.screenshot", "TARGET_CHANGED", "request serial does not match the observation")
		};
		return {
			ok: true,
			target: {
				identity: peeked.observation.identity,
				observationId: request.observationId,
				source: "observation"
			}
		};
	}
	const selection = await discoverDeviceTarget(deps, targets, targetSelectionKey(exec, adbWorld(config)), request.serial, randomUUID());
	if (!selection.ok) return {
		ok: false,
		outcome: selection.outcome
	};
	const observation = observations.put(exec.agent?.id ?? "unknown", selection.selection.identity, identityDigest(sha256, selection.selection.identity));
	return {
		ok: true,
		target: {
			identity: selection.selection.identity,
			observationId: observation.id,
			source: selection.selection.source
		}
	};
}
/**
* 无观测截图只有一次批准，批准必须覆盖“发现/选择目标 + 截图”，因为批准之后才
* 允许运行任何 adb。显式 serial 只描述该目标；自动选择规则只在没有显式目标时出现。
*/
function describeScreenshotDiscoveryPlan(request) {
	const capture = `Then capture one PNG screenshot into ${request.output} with screencap, pull it into the workspace and delete the device copy. The selected device is re-probed before capture. No app is installed, launched or stopped.`;
	if (request.serial !== void 0) return `No observation was supplied; the explicitly requested device ${request.serial} is used and no automatic target selection is performed. Run "adb devices -l" and "adb -s ${request.serial} shell getprop" to confirm that exact device (this may start the adb server), then continue only if it is online with a complete identity. ${capture}`;
	return `No observation was supplied: this approval covers discovering the target and capturing the screenshot; nothing runs before this approval. Run "adb devices -l" and probe each online device with "adb -s <serial> shell getprop" (this may start the adb server), then use the session target, the only online physical device with a complete identity, then the only online emulator with a complete identity; multiple similar candidates fail instead of choosing one. ${capture}`;
}
/** 执行已准备目标上的截图，并在返回前删掉本调用的设备副本；清理状态如实回报。 */
async function runDeviceScreenshot(services, binding, deps, exec, config, identity, output, source) {
	const serial = identity.serial;
	const cleanup = createDeviceCleanup({
		runner: services.cleanupRunner,
		adbPath: config.adbPath,
		serial,
		binding: {
			root: binding.root,
			mode: binding.mode,
			workspaceRoot: binding.workspaceRoot,
			...binding.sessionId !== void 0 ? { sessionId: binding.sessionId } : {}
		},
		...config.serverEndpoint !== void 0 ? { serverEndpoint: config.serverEndpoint } : {}
	});
	const devicePaths = /* @__PURE__ */ new Set();
	let cleanupFailed = false;
	let cleaned = false;
	const cleanDeviceFiles = async () => {
		if (cleaned) return;
		cleaned = true;
		for (const path of devicePaths) if (!await cleanup.remove(path)) cleanupFailed = true;
	};
	const target = {
		serial: identity.serial,
		transportId: identity.transportId,
		source
	};
	try {
		const result = await captureScreenshot({
			fs: services.fs,
			binding: { root: binding.root },
			serial,
			outputMaxBytes: config.outputMaxBytes,
			signal: exec.signal,
			port: {
				async run(args) {
					const run = await adbRun(deps, args, "device.screenshot", { serial });
					if (!run.ok) {
						const failure = run.outcome;
						return {
							ok: false,
							status: failure.status === "cancelled" || failure.status === "failed" || failure.status === "blocked" || failure.status === "effect-unknown" ? failure.status : "blocked",
							...failure.error !== void 0 ? { code: failure.error.code } : {},
							detail: failure.error?.message ?? failure.status
						};
					}
					return {
						ok: true,
						result: {
							stdout: run.stdout,
							stderr: run.stderr,
							truncated: run.truncated,
							exitCode: run.exitCode
						}
					};
				},
				ownDeviceFile(path) {
					devicePaths.add(path);
					cleanup.own(path);
				}
			}
		}, {
			output,
			token: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
		});
		await cleanDeviceFiles();
		const cleanupState = devicePaths.size === 0 ? "not-needed" : cleanupFailed ? "failed" : "completed";
		if (!result.ok) return {
			status: result.status,
			action: "device.screenshot",
			evidence: [],
			cleanup: cleanupState,
			target,
			output,
			error: {
				code: result.code ?? "CAPABILITY_UNAVAILABLE",
				message: cleanupFailed ? `${result.detail} (device temp cleanup: failed)` : result.detail
			}
		};
		if (cleanupFailed) return {
			status: "failed",
			action: "device.screenshot",
			evidence: [result.evidence],
			cleanup: "failed",
			target,
			output,
			artifact: result.evidence.source,
			error: {
				code: "CLEANUP_FAILED",
				message: "the device screenshot copy could not be removed; the workspace artifact is present but cleanup failed"
			}
		};
		return {
			status: "succeeded",
			action: "device.screenshot",
			evidence: [result.evidence],
			cleanup: cleanupState,
			target,
			output,
			artifact: result.evidence.source
		};
	} finally {
		await cleanDeviceFiles();
	}
}
/** 目标记忆的 adb world：执行门已确认 adbPath 存在，这里只做形状收窄。 */
function adbWorld(config) {
	return {
		adbPath: config.adbPath,
		...config.serverEndpoint !== void 0 ? { serverEndpoint: config.serverEndpoint } : {}
	};
}
function createDeviceTool(ctx, getConfig, observations, lock, targets, grants) {
	return {
		name: DEVICE_TOOL,
		description: "Observe and operate Android devices over adb. The first time an action type runs on a device in a session, host approval is requested; the approved grant is reused for the same action type and device for the rest of that session (discover and a screenshot without an observation reuse per session, device and action type; without an explicit serial they reuse per session and action type). A delegated role asks its delegating parent session for the first approval. discover observes one device (explicit serial or the session target, the only online physical device, or the only online emulator). screenshot captures the current screen into a new workspace PNG; install, launch and foreground change or read app/device state. It never falls back to a default device and never provides arbitrary adb arguments.",
		parameters: {
			action: {
				type: "string",
				enum: [
					"discover",
					"install",
					"launch",
					"foreground",
					"screenshot"
				],
				required: true,
				description: "discover: observe a device and return an observation id, source and enumeration. screenshot: capture the current screen to a new workspace PNG. install: install a workspace APK. launch: start the app launcher. foreground: read the current foreground package."
			},
			serial: {
				type: "string",
				description: "Exact device serial. Optional for discover and screenshot: without it the session target or the only physical/emulator device is used. Required for install/launch/foreground and must match the observation."
			},
			observationId: {
				type: "string",
				description: "Required for install/launch/foreground and must come from discover in this session. Optional for screenshot; when supplied it is re-verified and never falls back to automatic discovery."
			},
			artifact: {
				type: "string",
				description: "install only: APK path relative to the session workspace."
			},
			applicationId: {
				type: "string",
				description: "launch/foreground only: reverse-DNS package name."
			},
			output: {
				type: "string",
				description: "screenshot only: workspace-relative PNG path; the file must not already exist."
			}
		},
		output: toolOutput,
		isConcurrencySafe: () => false,
		async execute(args, nativeExec) {
			const exec = nativeExec;
			try {
				const config = getConfig();
				const gate = executionGate(config, "device", "adb");
				if (gate) return json(gate);
				const request = parseDeviceRequest(args);
				const services = servicesFor(ctx, exec);
				if (isOutcome(services)) return json(services);
				const binding = await bindProject(services, exec);
				if (isOutcome(binding)) return json(binding);
				const deps = deviceDeps(services, binding, exec, config);
				if (isOutcome(deps)) return json(deps);
				const hostPlatform = await requireSupportedPlatform(services, exec, "device");
				if (!hostPlatform.ok) return json(hostPlatform.outcome);
				if (request.action === "discover") {
					const approved = await askApproval(services, exec, DEVICE_TOOL, hostPlatform.platform, describeDevicePlan(request), {
						grants,
						reuse: {
							actionType: "device.discover",
							...request.serial !== void 0 ? { target: request.serial } : {},
							world: adbWorld(config)
						}
					});
					if (approved) return json(approved);
					const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session);
					if (!after || policyKey(after) !== policyKey(binding)) return json(blocked("device.discover", "POLICY_CHANGED", "session policy changed after approval; retry required"));
					const selection = await discoverDeviceTarget(deps, targets, targetSelectionKey(exec, adbWorld(config)), request.serial, randomUUID());
					if (!selection.ok) return json(selection.outcome);
					const identity = selection.selection.identity;
					const observation = observations.put(exec.agent?.id ?? "unknown", identity, identityDigest(sha256, identity));
					return json({
						status: "succeeded",
						action: "device.discover",
						evidence: [{
							kind: "device",
							source: identity.serial,
							digest: observation.digest
						}],
						cleanup: "not-needed",
						observationId: observation.id,
						expiresAt: new Date(observation.expiresAt).toISOString(),
						source: selection.selection.source,
						enumeration: selection.selection.enumeration,
						identity
					});
				}
				if (request.action === "screenshot") {
					let target;
					if (request.observationId === void 0) {
						const approved = await askApproval(services, exec, DEVICE_TOOL, hostPlatform.platform, describeScreenshotDiscoveryPlan(request), {
							grants,
							reuse: {
								actionType: "device.screenshot",
								...request.serial !== void 0 ? { target: request.serial } : {},
								world: adbWorld(config)
							}
						});
						if (approved) return json(approved);
						const resolved = await resolveScreenshotTarget(deps, observations, targets, exec, config, request);
						if (!resolved.ok) return json(resolved.outcome);
						target = resolved.target;
					} else {
						const resolved = await resolveScreenshotTarget(deps, observations, targets, exec, config, request);
						if (!resolved.ok) return json(resolved.outcome);
						target = resolved.target;
						const approved = await askApproval(services, exec, DEVICE_TOOL, hostPlatform.platform, describeDevicePlan(request, target.identity), {
							grants,
							reuse: {
								actionType: "device.screenshot",
								target: target.identity.serial,
								world: adbWorld(config)
							}
						});
						if (approved) return json(approved);
					}
					const prepared = await prepareObservedTarget(deps, lock, observations, {
						action: "device.screenshot",
						serial: target.identity.serial,
						observationId: target.observationId
					}, binding);
					if (!prepared.ok) return json(prepared.outcome);
					try {
						return json(await runDeviceScreenshot(services, binding, deps, exec, config, prepared.identity, request.output, target.source));
					} finally {
						prepared.release();
					}
				}
				const peeked = observations.getFor(request.observationId ?? "", exec.agent?.id ?? "unknown");
				if (!peeked.ok) return json(blocked(request.action, peeked.code, peeked.message));
				if (request.serial !== void 0 && request.serial !== peeked.observation.identity.serial) return json(blocked(request.action, "TARGET_CHANGED", "request serial does not match the observation"));
				const approved = await askApproval(services, exec, DEVICE_TOOL, hostPlatform.platform, describeDevicePlan(request, peeked.observation.identity), {
					grants,
					reuse: {
						actionType: `device.${request.action}`,
						target: peeked.observation.identity.serial,
						world: adbWorld(config)
					}
				});
				if (approved) return json(approved);
				const prepared = await prepareObservedTarget(deps, lock, observations, request, binding);
				if (!prepared.ok) return json(prepared.outcome);
				try {
					if (request.action === "install") return json(await runInstall(deps, binding, prepared.identity, request.artifact, exec));
					if (request.action === "launch") return json(await runLaunch(deps, prepared.identity, request.applicationId));
					return json(await runForeground(deps, prepared.identity, request.applicationId));
				} finally {
					prepared.release();
				}
			} catch (error) {
				if (error instanceof ArgumentError) return json(blocked("device", "ARGUMENT_INVALID", error.message));
				throw error;
			}
		}
	};
}
const ARTIFACT_DIGEST_LIMIT = 64 * 1024 * 1024;
async function runInstall(deps, binding, identity, artifact, exec) {
	const target = await binding.fs.resolve(artifact, {
		cwd: binding.root,
		signal: exec.signal
	});
	const info = await binding.fs.stat(target, exec.signal);
	if (!info || info.type !== "file") return blocked("install", "TARGET_REQUIRED", `artifact is not a readable file in this execution world: ${artifact}`);
	const path = binding.fs.processPath(target);
	const evidence = [{
		kind: "artifact",
		source: artifact
	}];
	if (typeof info.size === "number" && info.size <= ARTIFACT_DIGEST_LIMIT) {
		const bytes = await binding.fs.readBytes(target, exec.signal, ARTIFACT_DIGEST_LIMIT);
		evidence[0] = {
			kind: "artifact",
			source: artifact,
			digest: sha256(bytes)
		};
	}
	const installed = await adbRun(deps, [
		"install",
		"-r",
		path
	], "install", { serial: identity.serial });
	if (!installed.ok) {
		const interrupted = "exitCode" in installed.outcome && (installed.outcome.error?.code === "TIMEOUT" || installed.outcome.status === "cancelled");
		return {
			...installed.outcome,
			...interrupted ? {
				status: "effect-unknown",
				error: {
					code: installed.outcome.error?.code ?? "CANCELLED",
					message: "adb install was interrupted; installation effects are unconfirmed. No automatic retry."
				}
			} : {},
			evidence: [...evidence, ...installed.outcome.evidence]
		};
	}
	const streams = `${installed.stdout}\n${installed.stderr}`;
	const installFailureCode = streams.match(/\bINSTALL_FAILED_[A-Z0-9_]+\b/u)?.[0];
	const reportedFailure = installFailureCode !== void 0 || /\bFailure\b/iu.test(streams);
	const succeeded = installed.exitCode === 0 && !reportedFailure && /^\s*Success\s*$/mu.test(installed.stdout);
	const signatureAdvice = installFailureCode === "INSTALL_FAILED_UPDATE_INCOMPATIBLE" ? " Use an APK signed with the matching key, or explicitly choose uninstalling the existing app (which loses its app data); no uninstall or retry was performed." : "";
	return {
		status: succeeded ? "succeeded" : "failed",
		action: "install",
		evidence: [
			...evidence,
			{
				kind: "stdout",
				source: "bounded adb install stdout",
				digest: sha256(installed.stdout)
			},
			{
				kind: "stderr",
				source: "bounded adb install stderr",
				digest: sha256(installed.stderr)
			}
		],
		cleanup: "not-needed",
		stdout: installed.stdout,
		stderr: installed.stderr,
		exitCode: installed.exitCode,
		signal: installed.signal,
		truncated: installed.truncated,
		deviceOutput: installed.text.slice(0, 4096),
		...installFailureCode ? { installFailureCode } : {},
		...succeeded ? {} : { error: {
			code: "INSTALL_FAILED",
			message: `adb install exited with ${installed.exitCode}${installFailureCode ? `: ${installFailureCode}` : reportedFailure ? ": Failure reported" : ": no Success confirmation"}.${signatureAdvice}`
		} }
	};
}
async function runLaunch(deps, identity, applicationId) {
	const launched = await adbRun(deps, [
		"shell",
		"monkey",
		"-p",
		applicationId,
		"-c",
		"android.intent.category.LAUNCHER",
		"1"
	], "launch", { serial: identity.serial });
	if (!launched.ok) return launched.outcome;
	const failedLaunch = /No activities found|monkey aborted|Exception/iu.test(launched.text);
	return {
		status: failedLaunch ? "failed" : "succeeded",
		action: "launch",
		evidence: [{
			kind: "launch",
			source: applicationId
		}],
		cleanup: "not-needed",
		deviceOutput: launched.text.slice(0, 4096),
		...failedLaunch ? { error: {
			code: "CAPABILITY_UNAVAILABLE",
			message: "monkey reported that no launcher activity could be started"
		} } : {}
	};
}
async function runForeground(deps, identity, applicationId) {
	const dump = await adbRun(deps, [
		"shell",
		"dumpsys",
		"activity",
		"activities"
	], "foreground", { serial: identity.serial });
	if (!dump.ok) return dump.outcome;
	const foreground = parseForegroundPackage$1(dump.text);
	if (foreground === void 0) return blocked("foreground", "CAPABILITY_UNAVAILABLE", "the device output did not expose a foreground package; not guessing");
	return {
		status: foreground === applicationId ? "succeeded" : "failed",
		action: "foreground",
		evidence: [{
			kind: "foreground-package",
			source: foreground
		}],
		cleanup: "not-needed",
		foreground,
		...foreground === applicationId ? {} : { error: {
			code: "CAPABILITY_UNAVAILABLE",
			message: `${applicationId} is not the foreground package`
		} }
	};
}
function createProjectTool(ctx, getConfig, observations) {
	return {
		name: PROJECT_TOOL,
		description: "Inspect an Android project in this session workspace. \"inspect\" is a read-only static lead list and does not verify Gradle tasks. \"discover-build\" runs the configured Android CLI after host approval and returns verified module/variant facts with an id that the build tool requires.",
		parameters: {
			action: {
				type: "string",
				enum: ["inspect", "discover-build"],
				required: true,
				description: "inspect: static leads with truncated/diagnostics for scan gaps; missing is not exhaustive. discover-build: approved dynamic facts."
			},
			project: {
				type: "string",
				description: "Project directory: relative to the session workspace, or an absolute path for a project outside it. Defaults to the workspace root."
			},
			sandboxPermissions: {
				type: "string",
				enum: ["workspace-write", "danger-full-access"],
				description: "External project only; optional legacy field. Both values retain workspace-write confinement with this project as an exact extra writable root, never unconfined."
			},
			justification: {
				type: "string",
				description: "Optional reason for executing this external project in this call."
			}
		},
		output: toolOutput,
		isConcurrencySafe: (args) => args?.action === "inspect",
		async execute(args, nativeExec) {
			const exec = nativeExec;
			try {
				rejectUnknownKeys(args, [
					"action",
					"project",
					"sandboxPermissions",
					"justification"
				]);
				const config = getConfig();
				const action = requireEnum(args.action, "action", ["inspect", "discover-build"]);
				const gate = executionGate(config, action === "inspect" ? "project.inspect" : "project.discover-build", action === "inspect" ? "cli" : "cli");
				if (action === "discover-build" && gate) return json(gate);
				const project = args.project === void 0 ? void 0 : requireProjectPath(args.project, "project");
				const services = servicesFor(ctx, exec);
				if (isOutcome(services)) return json(services);
				const binding = await bindProject(services, exec, project);
				if (isOutcome(binding)) return json(binding);
				if (action === "inspect") return json(await runStaticInspect(binding, exec));
				const hostPlatform = await requireSupportedPlatform(services, exec, "project.discover-build");
				if (!hostPlatform.ok) return json(hostPlatform.outcome);
				const gated = escalationGate(binding, "project.discover-build", {
					...args.sandboxPermissions !== void 0 ? { sandboxPermissions: String(args.sandboxPermissions) } : {},
					...args.justification !== void 0 ? { justification: String(args.justification) } : {}
				}, exec);
				if (!gated.ok) return json(gated.outcome);
				const discovered = await discoverBuildFacts({
					services,
					binding,
					exec,
					config,
					platform: hostPlatform.platform,
					...gated.escalation ? { escalation: gated.escalation } : {}
				}, (/* @__PURE__ */ new Date()).toISOString());
				if (!discovered.ok) return json(discovered.outcome);
				const observation = observations.put(exec.agent?.id ?? "unknown", discovered.facts, digestDynamicFacts(sha256, discovered.facts));
				return json({
					status: "succeeded",
					action: "project.discover-build",
					evidence: [{
						kind: "android-cli",
						source: discovered.facts.cliPath,
						digest: sha256(discovered.facts.cliVersion)
					}, ...discovered.facts.modules.map((module) => ({
						kind: "module",
						source: `${module.path} (${module.variants.length} variants)`
					}))],
					cleanup: "not-needed",
					observationId: observation.id,
					expiresAt: new Date(observation.expiresAt).toISOString(),
					facts: discovered.facts,
					...gated.escalation !== void 0 ? { escalation: {
						mode: "workspace-write",
						additionalWritableRoots: [binding.root],
						justification: gated.escalation.justification
					} } : {}
				});
			} catch (error) {
				if (error instanceof ProjectBoundaryError) return json(error.result);
				if (error instanceof ArgumentError) return json(blocked("project", "ARGUMENT_INVALID", error.message));
				throw error;
			}
		}
	};
}
async function runStaticInspect(binding, exec) {
	const facts = await inspectStaticProject({
		projectRoot: binding.root,
		fs: binding.fs,
		signal: exec.signal
	});
	return {
		status: "succeeded",
		action: "project.inspect",
		evidence: facts.leads.map((lead) => ({
			kind: lead.kind,
			source: lead.path
		})),
		cleanup: "not-needed",
		facts
	};
}
/** 经批准运行 CLI 并把报告解析成动态事实；任何一步不符即不可用。 */
async function discoverBuildFacts(deps, observedAt) {
	const { services, binding, exec, config, platform } = deps;
	const platformChanged = await recheckPlatform(services, exec, "project.discover-build", platform);
	if (platformChanged) return {
		ok: false,
		outcome: platformChanged
	};
	if (!config.androidCli) return {
		ok: false,
		outcome: blocked("project.discover-build", "CAPABILITY_UNAVAILABLE", "Android CLI executable is not configured (androidCli.executable)")
	};
	if (config.privacy === void 0) return {
		ok: false,
		outcome: blocked("project.discover-build", "CAPABILITY_UNAVAILABLE", "Android CLI usage-collection privacy is not configured: verified-disabled or explicit-user-opt-in")
	};
	if (binding.external && deps.escalation === void 0) return {
		ok: false,
		outcome: blocked("project.discover-build", "CAPABILITY_UNAVAILABLE", "external project execution requires an approved scoped plan")
	};
	if (gradleScope(binding).mode === "read-only") return {
		ok: false,
		outcome: blocked("project.discover-build", "CAPABILITY_UNAVAILABLE", "discovery writes project metadata and requires a workspace-write (or wider) session policy")
	};
	let cliPath;
	try {
		cliPath = await services.subprocess.resolveExecutable(config.androidCli, void 0, exec.signal);
	} catch (error) {
		return {
			ok: false,
			outcome: blocked("project.discover-build", "CAPABILITY_UNAVAILABLE", error instanceof Error ? error.message : String(error))
		};
	}
	if (!platform.isAbsoluteHostPath(cliPath)) return {
		ok: false,
		outcome: blocked("project.discover-build", "CAPABILITY_UNAVAILABLE", "Android CLI did not resolve to an absolute host path")
	};
	if (deps.expectedCliPath !== void 0 && cliPath !== deps.expectedCliPath) return {
		ok: false,
		outcome: blocked("project.discover-build", "TARGET_CHANGED", "CLI path no longer matches the exact approved build re-verification plan")
	};
	const describeArgs = ["describe", `--project_dir=${binding.root}`];
	if (deps.approvalMode !== "covered") {
		await checkProjectExecution(services, binding, exec);
		const approved = await askApproval(services, exec, PROJECT_TOOL, platform, `Run the configured Android CLI in ${binding.root}: "${cliPath} --version" then "${cliPath} ${describeArgs.join(" ")}". It invokes Gradle and writes AGP metadata/caches inside the project; usage collection is ${config.privacy}.` + describeGradleScope(binding, platform, config, deps.escalation) + ` Network and device effects are not confined by the file sandbox; the approved wrapper is pinned by path and version/report policy is ${CLI_VERSION_POLICY}.`);
		if (approved) return {
			ok: false,
			outcome: approved
		};
	}
	const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session);
	if (!after || policyKey(after) !== policyKey(binding)) return {
		ok: false,
		outcome: blocked("project.discover-build", "POLICY_CHANGED", "session policy changed after approval; retry required")
	};
	await checkProjectExecution(services, binding, exec);
	const runOptions = {
		cwd: binding.root,
		...gradleScope(binding),
		env: gradleEnvironment(binding, platform, config),
		beforeSpawn: () => checkProjectExecution(services, binding, exec)
	};
	const versionMapped = mapRun("project.discover-build", await runBounded(services, {
		executable: cliPath,
		args: ["--version"],
		...runOptions,
		timeoutMs: VERSION_TIMEOUT_MS,
		outputMaxBytes: 64 * 1024
	}, exec.signal), []);
	if ("status" in versionMapped) return {
		ok: false,
		outcome: versionMapped
	};
	const cliVersion = parseAndroidCliVersion(versionMapped.result.stdout.text);
	if (!cliVersion) return {
		ok: false,
		outcome: blocked("project.discover-build", "CAPABILITY_UNAVAILABLE", `Android CLI version output must be stable semver (${CLI_VERSION_POLICY}): ${versionMapped.result.stdout.text.trim() || "unknown"}`)
	};
	const describeMapped = mapRun("project.discover-build", await runBounded(services, {
		executable: cliPath,
		args: describeArgs,
		...runOptions,
		timeoutMs: DISCOVERY_TIMEOUT_MS,
		outputMaxBytes: 1024 * 1024
	}, exec.signal), []);
	if ("status" in describeMapped) return {
		ok: false,
		outcome: describeMapped
	};
	if (describeMapped.result.exitCode !== 0) return {
		ok: false,
		outcome: failed("project.discover-build", "CAPABILITY_UNAVAILABLE", "Android CLI describe did not complete successfully")
	};
	let parsed;
	try {
		parsed = parseAndroidCliDescribe(describeMapped.result.stdout.text, binding.root, platform);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const stderrTail = describeMapped.result.stderr.text.trim().split("\n").slice(-6).join(" | ").slice(0, 800);
		return {
			ok: false,
			outcome: failed("project.discover-build", "CAPABILITY_UNAVAILABLE", stderrTail.length > 0 ? `${reason} (CLI stderr tail: ${stderrTail})` : reason)
		};
	}
	const wrapper = await binding.fs.resolve(parsed.gradleWrapper, { signal: exec.signal });
	if ((await binding.fs.stat(wrapper, exec.signal))?.type !== "file") return {
		ok: false,
		outcome: blocked("project.discover-build", "CAPABILITY_UNAVAILABLE", "Gradle wrapper declared by the CLI report is not readable")
	};
	const wrapperBytes = await binding.fs.readBytes(wrapper, exec.signal, 1024 * 1024);
	return {
		ok: true,
		facts: {
			projectRoot: binding.root,
			gradleWrapper: binding.fs.processPath(wrapper),
			cliVersion,
			observedAt,
			modules: parsed.modules,
			provenance: "android-cli-describe",
			cliPath,
			inputDigests: {
				gradlew: sha256(wrapperBytes),
				cli: sha256(cliPath)
			}
		}
	};
}
function createBuildTool(ctx, getConfig, observations) {
	return {
		name: BUILD_TOOL,
		description: "Run one exact Gradle build or test task for facts discovered by satellite_android_project, after host approval. No arbitrary flags, no additional tasks, no device interaction.",
		parameters: {
			action: {
				type: "string",
				enum: ["build", "test"],
				required: true,
				description: "build: assemble the selected variant. test: run the selected variant unit-test task."
			},
			observationId: {
				type: "string",
				required: true,
				description: "Id from satellite_android_project discover-build; it expires after a few minutes."
			},
			project: {
				type: "string",
				description: "Project directory: relative to the session workspace, or an absolute path outside it; must match the observation. Defaults to the workspace root."
			},
			sandboxPermissions: {
				type: "string",
				enum: ["workspace-write", "danger-full-access"],
				description: "External project only; optional legacy field. Both values retain workspace-write confinement with this project as an exact extra writable root, never unconfined."
			},
			justification: {
				type: "string",
				description: "Optional reason for building this external project in this call."
			},
			module: {
				type: "string",
				required: true,
				description: "Gradle module path exactly as reported, for example \":app\"."
			},
			variant: {
				type: "string",
				required: true,
				description: "Variant name exactly as reported, for example \"debug\"."
			},
			clean: {
				type: "boolean",
				description: "Run \"clean\" before the selected task; defaults to false."
			},
			offline: {
				type: "boolean",
				description: "Pass --offline; defaults to false."
			},
			rerunTasks: {
				type: "boolean",
				description: "Pass --rerun-tasks; defaults to false."
			}
		},
		output: toolOutput,
		isConcurrencySafe: () => false,
		async execute(args, nativeExec) {
			const exec = nativeExec;
			try {
				rejectUnknownKeys(args, [
					"action",
					"observationId",
					"project",
					"module",
					"variant",
					"clean",
					"offline",
					"rerunTasks",
					"sandboxPermissions",
					"justification"
				]);
				const config = getConfig();
				const action = requireEnum(args.action, "action", ["build", "test"]);
				const gate = executionGate(config, action, "cli");
				if (gate) return json(gate);
				const observationId = requireText(args.observationId, "observationId", 128);
				const modulePath = requireText(args.module, "module", 512);
				const variant = requireText(args.variant, "variant", 128);
				const clean = args.clean === void 0 ? false : requireBoolean(args.clean, "clean");
				const offline = args.offline === void 0 ? false : requireBoolean(args.offline, "offline");
				const rerunTasks = args.rerunTasks === void 0 ? false : requireBoolean(args.rerunTasks, "rerunTasks");
				const project = args.project === void 0 ? void 0 : requireProjectPath(args.project, "project");
				const services = servicesFor(ctx, exec);
				if (isOutcome(services)) return json(services);
				const binding = await bindProject(services, exec, project);
				if (isOutcome(binding)) return json(binding);
				const hostPlatform = await requireSupportedPlatform(services, exec, action);
				if (!hostPlatform.ok) return json(hostPlatform.outcome);
				const gated = escalationGate(binding, action, {
					...args.sandboxPermissions !== void 0 ? { sandboxPermissions: String(args.sandboxPermissions) } : {},
					...args.justification !== void 0 ? { justification: String(args.justification) } : {}
				}, exec);
				if (!gated.ok) return json(gated.outcome);
				const found = observations.getFor(observationId, exec.agent?.id ?? "unknown");
				if (!found.ok) return json(blocked(action, found.code, found.message));
				const facts = found.observation.facts;
				if (facts.projectRoot !== binding.root) return json(blocked(action, "TARGET_CHANGED", "build observation belongs to a different project root"));
				if (binding.mode === "read-only") return json(blocked(action, "CAPABILITY_UNAVAILABLE", "Gradle writes outputs and requires a workspace-write (or wider) session policy"));
				const module = facts.modules.find((entry) => entry.path === modulePath);
				if (!module) return json(blocked(action, "TARGET_REQUIRED", `module is not declared by the build observation: ${modulePath}`));
				if (!module.variants.some((entry) => entry.name === variant)) return json(blocked(action, "TARGET_REQUIRED", `variant is not declared for ${modulePath}: ${variant}`));
				const suffix = `${variant.charAt(0).toUpperCase()}${variant.slice(1)}`;
				const gradleTask = action === "build" ? `${modulePath}:assemble${suffix}` : `${modulePath}:test${suffix}UnitTest`;
				const taskNames = [...clean ? ["clean"] : [], gradleTask];
				const flags = [
					"--console=plain",
					...offline ? ["--offline"] : [],
					...rerunTasks ? ["--rerun-tasks"] : [],
					...binding.external ? ["--no-daemon"] : []
				];
				const argv = [...taskNames, ...flags];
				const env = gradleEnvironment(binding, hostPlatform.platform, config);
				await checkProjectExecution(services, binding, exec);
				const approved = await askApproval(services, exec, BUILD_TOOL, hostPlatform.platform, `Run "${facts.gradleWrapper} ${argv.join(" ")}" in ${binding.root} (module ${modulePath}, variant ${variant}). It writes build outputs and caches under the workspace and may download dependencies. Session sandbox: ${binding.mode} at ${binding.workspaceRoot}. No device operation is requested by this tool. Before the build starts, re-check facts with "${facts.cliPath} --version" then "${facts.cliPath} describe --project_dir=${binding.root}".` + describeGradleScope(binding, hostPlatform.platform, config, gated.escalation));
				if (approved) return json(approved);
				const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session);
				if (!after || policyKey(after) !== policyKey(binding)) return json(blocked(action, "POLICY_CHANGED", "session policy changed after approval; retry required"));
				const reverified = await discoverBuildFacts({
					services,
					binding,
					exec,
					config,
					platform: hostPlatform.platform,
					approvalMode: "covered",
					expectedCliPath: facts.cliPath,
					...gated.escalation ? { escalation: gated.escalation } : {}
				}, (/* @__PURE__ */ new Date()).toISOString());
				if (!reverified.ok) return json(blocked(action, "TARGET_CHANGED", `re-verification failed before building: ${reverified.outcome.error?.message ?? reverified.outcome.status}`));
				if (digestDynamicFacts(sha256, reverified.facts) !== found.observation.modelDigest) return json(blocked(action, "TARGET_CHANGED", "project build facts changed after the observation; discover again before building"));
				if (!reverified.facts.modules.find((entry) => entry.path === modulePath)?.variants.some((entry) => entry.name === variant)) return json(blocked(action, "TARGET_CHANGED", "the selected module/variant is no longer declared"));
				const run = await runBounded(services, {
					executable: facts.gradleWrapper,
					args: argv,
					cwd: binding.root,
					...gradleScope(binding),
					beforeSpawn: () => checkProjectExecution(services, binding, exec),
					timeoutMs: config.operationTimeoutMs,
					outputMaxBytes: config.outputMaxBytes,
					...env ? { env } : {}
				}, exec.signal);
				const mapped = mapRun(action, run, [{
					kind: "gradle-task",
					source: argv.join(" "),
					digest: sha256(`${modulePath}:${variant}`)
				}]);
				if ("status" in mapped) {
					if (mapped.status === "failed" && mapped.error?.code === "TIMEOUT") return json(effectUnknown(action, "EFFECT_UNKNOWN", "Gradle did not finish before its deadline; build outputs may be partial"));
					return json(mapped);
				}
				const result = mapped.result;
				const failedBuild = result.exitCode !== 0;
				const expectedArtifacts = action === "build" ? facts.modules.find((entry) => entry.path === modulePath)?.variants.find((entry) => entry.name === variant)?.artifacts ?? [] : [];
				const artifactEvidence = [];
				const missingArtifacts = [];
				for (const artifact of expectedArtifacts) {
					const target = await binding.fs.resolve(artifact.path, { signal: exec.signal });
					const info = await binding.fs.stat(target, exec.signal);
					if (!info || info.type !== "file") {
						missingArtifacts.push(artifact.path);
						continue;
					}
					const entry = {
						kind: "artifact",
						source: artifact.path
					};
					if (typeof info.size === "number" && info.size <= ARTIFACT_DIGEST_LIMIT) entry.digest = sha256(await binding.fs.readBytes(target, exec.signal, ARTIFACT_DIGEST_LIMIT));
					artifactEvidence.push(entry);
				}
				const artifactProblem = !failedBuild && expectedArtifacts.length > 0 && missingArtifacts.length > 0;
				return json({
					status: failedBuild || artifactProblem ? "failed" : "succeeded",
					action,
					evidence: [
						{
							kind: "gradle-task",
							source: argv.join(" "),
							digest: sha256(`${modulePath}:${variant}`)
						},
						...artifactEvidence,
						{
							kind: "stdout",
							source: "bounded process output",
							digest: sha256(result.stdout.text)
						}
					],
					cleanup: result.cleanup === "completed" ? "not-needed" : "failed",
					stdout: result.stdout.text,
					stderr: result.stderr.text,
					truncated: result.stdout.truncated || result.stderr.truncated,
					...expectedArtifacts.length > 0 ? { artifacts: {
						expected: expectedArtifacts.length,
						verified: artifactEvidence.length,
						missing: missingArtifacts
					} } : {},
					...binding.external && gated.escalation !== void 0 ? { escalation: {
						mode: "workspace-write",
						additionalWritableRoots: [binding.root],
						justification: gated.escalation.justification
					} } : {},
					...run.ok && run.result.unconfined ? { unconfined: true } : {},
					...failedBuild ? { error: {
						code: "CAPABILITY_UNAVAILABLE",
						message: `Gradle exited with ${result.exitCode}`
					} } : artifactProblem ? { error: {
						code: "EFFECT_UNKNOWN",
						message: `Gradle exited 0 but these declared artifacts are missing: ${missingArtifacts.join(", ")}`
					} } : {}
				});
			} catch (error) {
				if (error instanceof ProjectBoundaryError) return json(error.result);
				if (error instanceof ArgumentError) return json(blocked("build", "ARGUMENT_INVALID", error.message));
				throw error;
			}
		}
	};
}
/**
* 旅程与采集共用同一份"adb 已解析、项目已绑定"的依赖对象。
* 两个模块都只执行固定 argv；批准由本层在调用前完成。
*/
function deviceLikeDeps(services, binding, exec, config, serial) {
	return {
		cleanup: createDeviceCleanup({
			runner: services.cleanupRunner,
			adbPath: config.adbPath,
			serial,
			...config.serverEndpoint !== void 0 ? { serverEndpoint: config.serverEndpoint } : {},
			binding: {
				root: binding.root,
				mode: binding.mode,
				workspaceRoot: binding.workspaceRoot,
				...binding.sessionId !== void 0 ? { sessionId: binding.sessionId } : {}
			}
		}),
		fs: binding.fs,
		sandbox: services.sandbox,
		subprocess: services.subprocess,
		binding: {
			root: binding.root,
			mode: binding.mode,
			workspaceRoot: binding.workspaceRoot,
			...binding.sessionId !== void 0 ? { sessionId: binding.sessionId } : {}
		},
		exec,
		adbPath: config.adbPath,
		...config.serverEndpoint !== void 0 ? { serverEndpoint: config.serverEndpoint } : {},
		operationTimeoutMs: config.operationTimeoutMs,
		outputMaxBytes: config.outputMaxBytes
	};
}
function createJourneyTool(ctx, getConfig, observations, lock, grants) {
	return {
		name: JOURNEY_TOOL,
		description: "Run one bounded UI journey on an explicitly named device: a fixed list of tap/text/key/wait/assert steps with screenshot capture. Each step maps to one exact adb command; asserts that cannot be evaluated fail instead of passing. Asks host approval once per session and device for the journey action type; the approved grant is reused for the rest of that session (a delegated role asks its delegating parent session for the first approval).",
		parameters: {
			serial: {
				type: "string",
				required: true,
				description: "Exact device serial; must match the observation."
			},
			observationId: {
				type: "string",
				required: true,
				description: "Id from satellite_android_device discover. The device is re-verified and locked before the first step."
			},
			applicationId: {
				type: "string",
				required: true,
				description: "Reverse-DNS package under test."
			},
			steps: {
				type: "array",
				required: true,
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						action: {
							type: "string",
							enum: [
								"tap",
								"text",
								"key",
								"wait",
								"assert-foreground",
								"assert-ui-text",
								"screenshot"
							],
							description: "Exact action of this step; supply only the fields listed for it."
						},
						x: {
							type: "integer",
							description: "tap only: x coordinate, 0–100000."
						},
						y: {
							type: "integer",
							description: "tap only: y coordinate, 0–100000."
						},
						text: {
							type: "string",
							description: "text: max 1024 printable ASCII chars; punctuation and leading \"-\" allowed, literal %s rejected; no Unicode input. assert-ui-text: max 512 chars."
						},
						key: {
							type: "string",
							enum: [...JOURNEY_KEYS],
							description: "key only: one of the listed key codes, exactly as spelled."
						},
						ms: {
							type: "integer",
							description: "wait only: 1–30000 milliseconds."
						},
						package: {
							type: "string",
							description: "assert-foreground only: the reverse-DNS package that must be in the foreground."
						},
						output: {
							type: "string",
							description: "screenshot only: workspace-relative path for the PNG; new files only."
						}
					}
				},
				description: "At most 30 steps, executed in order; the first failed step stops the rest. Unknown fields are rejected before any device command runs."
			}
		},
		output: toolOutput,
		isConcurrencySafe: () => false,
		async execute(args, nativeExec) {
			const exec = nativeExec;
			try {
				const config = getConfig();
				const gate = executionGate(config, "journey", "adb");
				if (gate) return json(gate);
				const { observationId: journeyObservation, ...journeyArgs } = args;
				const request = parseJourneyRequest(journeyArgs);
				const services = servicesFor(ctx, exec);
				if (isOutcome(services)) return json(services);
				const binding = await bindProject(services, exec);
				if (isOutcome(binding)) return json(binding);
				if (!config.adbPath) return json(blocked("journey", "CAPABILITY_UNAVAILABLE", "adb executable is not configured (adbPath)"));
				const hostPlatform = await requireSupportedPlatform(services, exec, "journey");
				if (!hostPlatform.ok) return json(hostPlatform.outcome);
				const peeked = observations.getFor(journeyObservation ?? "", exec.agent?.id ?? "unknown");
				if (!peeked.ok) return json(blocked("journey", peeked.code, peeked.message));
				if (peeked.observation.identity.serial !== request.serial) return json(blocked("journey", "TARGET_CHANGED", "request serial does not match the observation"));
				const approved = await askApproval(services, exec, JOURNEY_TOOL, hostPlatform.platform, `${describeJourneyPlan(request)} Verified target: ${peeked.observation.identity.serial} (transport ${peeked.observation.identity.transportId}).`, {
					grants,
					reuse: {
						actionType: "journey",
						target: request.serial,
						world: adbWorld(config)
					}
				});
				if (approved) return json(approved);
				const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session);
				if (!after || policyKey(after) !== policyKey(binding)) return json(blocked("journey", "POLICY_CHANGED", "session policy changed after approval; retry required"));
				const deps = deviceLikeDeps(services, binding, exec, config, request.serial);
				const deviceDeps = deviceDepsFor(services, binding, exec, config);
				if (isOutcome(deviceDeps)) return json(deviceDeps);
				const prepared = await prepareObservedTarget(deviceDeps, lock, observations, {
					action: "journey",
					serial: request.serial,
					observationId: journeyObservation
				}, binding);
				if (!prepared.ok) return json(prepared.outcome);
				try {
					return json(await runJourney(deps, request, Date.now()));
				} finally {
					prepared.release();
				}
			} catch (error) {
				if (error instanceof ArgumentError) return json(blocked("journey", "ARGUMENT_INVALID", error.message));
				throw error;
			}
		}
	};
}
function createCaptureTool(ctx, getConfig, observations, lock, grants) {
	return {
		name: CAPTURE_TOOL,
		description: "Run one bounded capture on an explicitly named device: logcat dump, screen recording, perfetto trace or meminfo. Each action completes start → bounded window → stop → pull → verify → cleanup inside one call, and artifacts are verified on disk. Asks host approval once per session, device and capture action; each approved capture action is reused for the rest of that session (a delegated role asks its delegating parent session for the first approval).",
		parameters: {
			action: {
				type: "string",
				enum: [
					"logcat",
					"record",
					"perfetto",
					"memory"
				],
				required: true,
				description: "Capture kind. memory requires applicationId; perfetto requires configPath."
			},
			serial: {
				type: "string",
				required: true,
				description: "Exact device serial; must match the observation."
			},
			observationId: {
				type: "string",
				required: true,
				description: "Id from satellite_android_device discover. The device is re-verified and locked for the capture."
			},
			applicationId: {
				type: "string",
				description: "Package scope for logcat (--pid) and the subject of memory."
			},
			durationSeconds: {
				type: "integer",
				required: true,
				description: "Bounded capture window, 1–120 seconds."
			},
			output: {
				type: "string",
				required: true,
				description: "Workspace-relative artifact path; new files only."
			},
			configPath: {
				type: "string",
				description: "perfetto only: workspace-relative existing trace config file."
			}
		},
		output: toolOutput,
		isConcurrencySafe: () => false,
		async execute(args, nativeExec) {
			const exec = nativeExec;
			try {
				const config = getConfig();
				const gate = executionGate(config, "capture", "adb");
				if (gate) return json(gate);
				const { observationId: captureObservation, ...captureArgs } = args;
				const request = parseCaptureRequest(captureArgs);
				const services = servicesFor(ctx, exec);
				if (isOutcome(services)) return json(services);
				const binding = await bindProject(services, exec);
				if (isOutcome(binding)) return json(binding);
				if (!config.adbPath) return json(blocked("capture", "CAPABILITY_UNAVAILABLE", "adb executable is not configured (adbPath)"));
				const hostPlatform = await requireSupportedPlatform(services, exec, "capture");
				if (!hostPlatform.ok) return json(hostPlatform.outcome);
				const peeked = observations.getFor(captureObservation ?? "", exec.agent?.id ?? "unknown");
				if (!peeked.ok) return json(blocked("capture", peeked.code, peeked.message));
				if (peeked.observation.identity.serial !== request.serial) return json(blocked("capture", "TARGET_CHANGED", "request serial does not match the observation"));
				const approved = await askApproval(services, exec, CAPTURE_TOOL, hostPlatform.platform, `${describeCapturePlan(request)} Verified target: ${peeked.observation.identity.serial} (transport ${peeked.observation.identity.transportId}).`, {
					grants,
					reuse: {
						actionType: `capture.${request.action}`,
						target: request.serial,
						world: adbWorld(config)
					}
				});
				if (approved) return json(approved);
				const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session);
				if (!after || policyKey(after) !== policyKey(binding)) return json(blocked("capture", "POLICY_CHANGED", "session policy changed after approval; retry required"));
				const deps = { ...deviceLikeDeps(services, binding, exec, config, request.serial) };
				const deviceDeps = deviceDepsFor(services, binding, exec, config);
				if (isOutcome(deviceDeps)) return json(deviceDeps);
				const prepared = await prepareObservedTarget(deviceDeps, lock, observations, {
					action: "capture",
					serial: request.serial,
					observationId: captureObservation
				}, binding);
				if (!prepared.ok) return json(prepared.outcome);
				try {
					return json(await runCapture(deps, request, Date.now()));
				} finally {
					prepared.release();
				}
			} catch (error) {
				if (error instanceof ArgumentError) return json(blocked("capture", "ARGUMENT_INVALID", error.message));
				throw error;
			}
		}
	};
}
//#endregion
export { BUILD_TOOL, CAPTURE_TOOL, DEFAULT_OPERATION_TIMEOUT_MS, DEFAULT_OUTPUT_MAX_BYTES, DEVICE_TOOL, EMULATOR_TOOL, JOURNEY_TOOL, PROJECT_TOOL, discoverBuildFacts, registerAndroidExecutionTools };
