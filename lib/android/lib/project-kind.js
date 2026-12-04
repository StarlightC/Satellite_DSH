//#region src/lib/contracts.ts
const MATCH_YES = Object.freeze({ kind: "yes" });
const MATCH_NO = Object.freeze({ kind: "no" });
const READY = Object.freeze({ ready: true });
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
const PROJECT_KIND_ANDROID = "android";
const PROJECT_KIND_OTHER = "other";
/** 识别预算；超出任何一项都返回 undefined（不提供事实），不猜平台。 */
const PROJECT_KIND_LIMITS = Object.freeze({
	/** 最多读取的构建文件数。 */
	buildFiles: 50,
	/** 单个构建文件的最大字节数。 */
	buildFileBytes: 256 * 1024,
	/** settings 中 include 的模块数上限。 */
	includeModules: 50,
	/** 最多检查 Manifest 的根层目录数。 */
	candidateDirs: 50
});
const ANDROID_PLUGIN_ID = /com\.android\.(?:application|library|test|dynamic-feature)/u;
const ANDROID_BLOCK = /\bandroid\s*\{/u;
function looksLikeAndroidBuild(text) {
	return ANDROID_PLUGIN_ID.test(text) || ANDROID_BLOCK.test(text);
}
/** 从 `include ':app', ':feature:login'` / `include(":app")` 提取模块相对路径。 */
function includedModules(settings) {
	const modules = [];
	const collect = (body) => {
		for (const literal of body.matchAll(/['"]([^'"]+)['"]/gu)) {
			const path = (literal[1] ?? "").trim();
			if (!path.startsWith(":")) continue;
			const relative = path.slice(1).split(":").join("/");
			if (relative.length > 0) modules.push(relative);
		}
	};
	for (const match of settings.matchAll(/\binclude\s*\(([\s\S]*?)\)/gu)) collect(match[1] ?? "");
	for (const line of settings.split("\n")) {
		const match = /^\s*include\b(?!\s*\()(.*)$/u.exec(line);
		if (match) collect(match[1] ?? "");
	}
	return modules;
}
/**
* 有界识别会话工作区的项目平台：读取根构建文件、settings include 的模块与一层子目录，
* 不运行 Gradle、不按目录名猜测。读取失败或超出预算时返回 undefined。
*/
async function detectProjectKind(params) {
	const { projectRoot, fs, signal } = params;
	try {
		const staticFacts = await inspectStaticProject({
			projectRoot,
			fs,
			signal
		});
		if (staticFacts.truncated || staticFacts.diagnostics.length > 0) return void 0;
		const resolveIn = (relative) => fs.resolve(relative, {
			cwd: projectRoot,
			signal
		});
		const rootTarget = await resolveIn(".");
		const withinRoot = (target) => {
			try {
				return fs.contains(rootTarget, target);
			} catch {
				return false;
			}
		};
		const readBuildFile = async (path) => {
			const target = await fs.resolve(path, {
				cwd: projectRoot,
				signal
			});
			if (!withinRoot(target)) throw new Error(`build file is outside the workspace: ${path}`);
			const info = await fs.stat(target, signal);
			if (!info || info.type !== "file") throw new Error(`build file is unreadable: ${path}`);
			if (info.size !== void 0 && info.size > PROJECT_KIND_LIMITS.buildFileBytes) throw new Error(`build file exceeds ${PROJECT_KIND_LIMITS.buildFileBytes} bytes: ${path}`);
			return new TextDecoder().decode(await fs.readBytes(target, signal, PROJECT_KIND_LIMITS.buildFileBytes));
		};
		const settingsFiles = staticFacts.leads.filter((lead) => lead.kind === "settings");
		const buildFiles = staticFacts.leads.filter((lead) => lead.kind !== "settings").map((lead) => lead.path);
		const modulePaths = /* @__PURE__ */ new Set();
		for (const lead of settingsFiles) {
			const text = await readBuildFile(lead.path);
			if (looksLikeAndroidBuild(text)) return PROJECT_KIND_ANDROID;
			for (const module of includedModules(text)) {
				if (module.split("/").some((part) => part.length === 0 || part === "." || part === "..")) return void 0;
				modulePaths.add(module);
			}
		}
		if (modulePaths.size > PROJECT_KIND_LIMITS.includeModules) return void 0;
		const seen = new Set(buildFiles);
		for (const module of modulePaths) for (const name of ["build.gradle.kts", "build.gradle"]) {
			const target = await resolveIn(`${module}/${name}`);
			if (!withinRoot(target)) return void 0;
			const info = await fs.stat(target, signal);
			if (!info) continue;
			if (info.type !== "file") continue;
			const path = fs.processPath(target);
			if (!seen.has(path)) {
				seen.add(path);
				buildFiles.push(path);
			}
			break;
		}
		if (buildFiles.length > PROJECT_KIND_LIMITS.buildFiles) return void 0;
		for (const path of buildFiles) if (looksLikeAndroidBuild(await readBuildFile(path))) return PROJECT_KIND_ANDROID;
		const candidates = /* @__PURE__ */ new Set([""]);
		const entries = await fs.listDir(rootTarget, signal);
		let directories = 0;
		for (const entry of entries) {
			if (entry.type !== "directory") continue;
			if (entry.name.startsWith(".") || entry.name === "build" || entry.name === "node_modules") continue;
			directories += 1;
			if (directories > PROJECT_KIND_LIMITS.candidateDirs) return void 0;
			candidates.add(entry.name);
		}
		for (const module of modulePaths) candidates.add(module);
		for (const directory of candidates) {
			const target = await resolveIn(directory.length === 0 ? "src/main/AndroidManifest.xml" : `${directory}/src/main/AndroidManifest.xml`);
			if (!withinRoot(target)) return void 0;
			if ((await fs.stat(target, signal))?.type === "file") return PROJECT_KIND_ANDROID;
		}
		return PROJECT_KIND_OTHER;
	} catch {
		return;
	}
}
//#endregion
//#region src/android/lib/extension.ts
const PROJECT_KIND_FACT = "projectKind";
const PROJECT_KIND = "android";
Object.freeze({
	values: Object.freeze([PROJECT_KIND]),
	example: Object.freeze({ [PROJECT_KIND_FACT]: PROJECT_KIND })
});
//#endregion
//#region src/android/lib/project-kind.ts
/** 需要 `projectKind` 的公共插槽；每个插槽一个 provider，交由 registry 先执行再重算。 */
const PROJECT_KIND_SLOTS = Object.freeze([
	"context.before",
	"solution.before",
	"review.after",
	"validate.before",
	"validate.after",
	"signoff.before"
]);
/** 稳定 id：槽位名换成连字符，避免与真实扩展 id 混淆。 */
function projectKindProviderId(slot) {
	return `android.project-kind.${slot.split(".").join("-")}`;
}
function createAndroidProjectKindProvider(slot) {
	return {
		id: projectKindProviderId(slot),
		slot,
		slotVersion: 1,
		provides: [PROJECT_KIND_FACT],
		match(facts) {
			return facts.values["projectKind"] === void 0 ? MATCH_YES : MATCH_NO;
		},
		ready() {
			return READY;
		},
		verify(name, value, facts) {
			if (name !== "projectKind") return false;
			if (facts.values["projectKind"] !== void 0) return false;
			return value === "android" || value === "other";
		},
		async run(execution) {
			const scope = execution;
			const workspace = scope?.workspace;
			if (!workspace || typeof workspace.root !== "string") return {
				status: "completed",
				note: "会话工作区读取能力不可用，未推断 projectKind"
			};
			const kind = await detectProjectKind({
				projectRoot: workspace.root,
				fs: workspace.fs,
				signal: scope?.signal ?? new AbortController().signal
			});
			if (kind === void 0) return {
				status: "completed",
				note: "工作区读取失败或超出有界范围，未推断 projectKind"
			};
			return {
				status: "completed",
				facts: { [PROJECT_KIND_FACT]: kind }
			};
		}
	};
}
/** 本组件注册的全部 `projectKind` provider（每个需要的插槽一个）。 */
function createAndroidProjectKindProviders() {
	return PROJECT_KIND_SLOTS.map((slot) => createAndroidProjectKindProvider(slot));
}
//#endregion
export { PROJECT_KIND_SLOTS, createAndroidProjectKindProvider, createAndroidProjectKindProviders, projectKindProviderId };
