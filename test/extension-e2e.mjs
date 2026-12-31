import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TMPDIR = os.tmpdir();
const tmpPath = (name) => join(TMPDIR, name);

let pass = 0, fail = 0;
const check = (name, cond, extra = "") => {
	if (cond) { pass++; console.log(`PASS ${name}${extra ? " — " + extra : ""}`); }
	else { fail++; console.log(`FAIL ${name}${extra ? " — " + extra : ""}`); }
};

const configDir = tmpPath("pi-prune-ext-config");
fs.rmSync(configDir, { recursive: true, force: true });
fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(join(configDir, "pi-prune.json"), JSON.stringify({
	protectTurns: 2,
	autoPrune: { reclaimablePercent: 1, minReclaimableTokens: 1, cooldownMinutes: 0 },
	alertPercent: null,
}));
process.env.PI_CODING_AGENT_DIR = configDir;

const { default: factory, collectPruneStats } = await import("../extensions/pi-prune.ts");

execFileSync(process.execPath, [join(ROOT, "test", "make-fixture.mjs"), TMPDIR], { cwd: ROOT, stdio: "pipe" });
const sessionFile = tmpPath("pi-prune-extension-e2e.jsonl");
fs.copyFileSync(join(TMPDIR, "pi-prune-fixture.jsonl"), sessionFile);
const sm = SessionManager.open(sessionFile);

const handlers = {};
const commands = {};
const tools = {};
const notices = [];
const pi = {
	on: (name, fn) => { handlers[name] = fn; },
	registerCommand: (name, options) => { commands[name] = options; },
	registerTool: (tool) => { tools[tool.name] = tool; },
	getSettings: () => ({ compaction: { reserveTokens: 16384 } }),
};
factory(pi);

check("handlers registered", ["session_start", "session_compact", "turn_end", "agent_settled", "agent_start", "session_before_switch", "session_before_fork", "session_shutdown"].every((n) => typeof handlers[n] === "function"));
check("commands registered", ["ctx", "prune", "unprune", "prune-config"].every((n) => typeof commands[n]?.handler === "function"));
check("prune_recall tool registered", typeof tools.prune_recall?.execute === "function");

const ctx = {
	mode: "tui",
	hasUI: false,
	cwd: process.cwd(),
	sessionManager: sm,
	model: { provider: "test", id: "test-model", contextWindow: 200000 },
	getContextUsage: () => ({ tokens: 180000, contextWindow: 200000, percent: 90 }),
	isIdle: () => true,
	ui: { notify: (message, type) => notices.push({ message, type }) },
};

const aborted = await handlers.turn_end({ outcome: "aborted" }, ctx);
check("aborted turn does nothing", aborted === undefined && notices.length === 0);

const result = await handlers.turn_end({ outcome: "completed" }, ctx);
check("turn_end returns boundary drafts", result?.entries?.length > 1 && result.entries[0].type === "custom");
check("turn_end notifies auto prune", notices.some((n) => n.message.includes("auto-prune (")));
// pi applies drafts after the handler returns, so the count must not claim to be applied.
const queuedNotice = notices.find((n) => n.message.includes("auto-prune ("));
check("turn_end reports edits as queued, not applied", /\d+ edits queued/.test(queuedNotice?.message ?? ""), queuedNotice?.message);

for (const draft of result.entries) {
	if (draft.type === "custom") sm.appendCustomEntry(draft.customType, draft.data);
	else sm.appendContextEdit(draft.targetId, draft.replacement);
}
const stats = collectPruneStats(sm.getBranch());
check("boundary batch persisted", stats.batches === 1 && stats.auto === 1 && stats.netTokens > 0);

const recallRecord = sm.getBranch().find((e) => e.type === "custom" && e.customType === "pi-prune-record");
const stubEdit = recallRecord?.data?.edits?.find((e) => e.kind === "tool-stub");
const argsEdit = recallRecord?.data?.edits?.find((e) => e.kind === "args-clear");
if (!stubEdit) throw new Error("fixture produced no tool-stub edit for recall");
const recallCtx = { ...ctx, sessionManager: sm };
const recalled = await tools.prune_recall.execute("call1", { ids: [stubEdit.targetId, "missing"] }, null, null, recallCtx);
check("recall returns original stub content", recalled.content[0].text.includes(stubEdit.original[0].text.slice(0, 40)));
check("recall marks tool output as a snapshot", recalled.content[0].text.includes("original tool output from that turn, the source may have changed since"));
check("recall refuses unknown ids", recalled.content[0].text.includes("not a pruned entry"));
if (argsEdit) {
	const argsRecalled = await tools.prune_recall.execute("call2", { ids: [argsEdit.targetId] }, null, null, recallCtx);
	check("recall returns cleared args", argsRecalled.content[0].text.includes("toolCall"));
}
const hugeBranch = [{ id: "rec-huge", type: "custom", customType: "pi-prune-record", data: { netTokens: 1, edits: [{ targetId: "huge", kind: "tool-stub", tokens: 20000, original: [{ type: "text", text: "x".repeat(60000) }] }] } }];
const hugeCtx = { ...ctx, sessionManager: { getBranch: () => hugeBranch, buildSessionProjection: () => ({ entries: [] }) } };
const hugeRecalled = await tools.prune_recall.execute("call3", { ids: ["huge"] }, null, null, hugeCtx);
check("recall truncates large originals", hugeRecalled.content[0].text.includes("Output truncated"));
const undoneCtx = {
	...ctx,
	sessionManager: {
		getBranch: () => [...hugeBranch, { id: "undo", type: "custom", customType: "pi-prune-unprune-marker", data: { recordId: "rec-huge" } }],
		buildSessionProjection: () => ({ entries: [] }),
	},
};
const undoneRecalled = await tools.prune_recall.execute("call4", { ids: ["huge"] }, null, null, undoneCtx);
check("recall refuses undone batches", undoneRecalled.content[0].text.includes("not a pruned entry"));

const before = sm.buildSessionProjection().entries.length;
const branchBeforeLow = sm.getBranch().length;
const ctxLow = { ...ctx, getContextUsage: () => ({ tokens: 1000, contextWindow: 200000, percent: 0 }) };
const second = await handlers.turn_end({ outcome: "completed" }, ctxLow);
check("below threshold no prune", second === undefined && sm.getBranch().length === branchBeforeLow);

const configFilePath = join(configDir, "pi-prune.json");
await commands["prune-config"].handler("protectTurns=3 autoPrune.contextPercent=85", ctx);
const patchedConfig = JSON.parse(fs.readFileSync(configFilePath, "utf8"));
check("prune-config key=value writes config", patchedConfig.protectTurns === 3 && patchedConfig.autoPrune.contextPercent === 85);
await commands["prune-config"].handler("reset", ctx);
const resetConfig = JSON.parse(fs.readFileSync(configFilePath, "utf8"));
check("prune-config reset writes defaults", resetConfig.protectTurns === 2 && resetConfig.alertPercent === 60 && resetConfig.autoPrune === false);

let uiStep = 0;
const uiScript = [
	{ select: "Protect turns: 2" },
	{ input: "3" },
	{ select: "Done" },
];
const uiCtx = {
	...ctx,
	hasUI: true,
	ui: {
		notify: (message, type) => notices.push({ message, type }),
		select: async () => uiScript[uiStep++]?.select,
		input: async () => uiScript[uiStep++]?.input,
		confirm: async () => true,
	},
};
await commands["prune-config"].handler("", uiCtx);
const wizardConfig = JSON.parse(fs.readFileSync(configFilePath, "utf8"));
check("prune-config wizard writes config", wizardConfig.protectTurns === 3);
notices.length = 0;
await commands["prune-config"].handler("show", ctx);
check("prune-config show prints path", notices.some((n) => n.message.includes(configFilePath)));
notices.length = 0;
await commands["prune-config"].handler("protectTurns", ctx);
check("prune-config rejects malformed args", notices.some((n) => n.type === "error" && n.message.includes("expected key=value")));

fs.writeFileSync(join(configDir, "pi-prune.json"), "{ not json");
notices.length = 0;
handlers.session_start({}, ctx);
check("bad config warns on session start", notices.some((n) => n.type === "warning" && n.message.includes("pi-prune config")));
check("session start keeps projection stable", sm.buildSessionProjection().entries.length === before);

// --- command unhappy paths ---
const commandSession = tmpPath("pi-prune-extension-commands.jsonl");
fs.copyFileSync(join(TMPDIR, "pi-prune-fixture.jsonl"), commandSession);
const smCmd = SessionManager.open(commandSession);
const cmdCtx = {
	...ctx,
	sessionManager: smCmd,
	ui: {
		notify: (message, type) => notices.push({ message, type }),
		custom: async () => {},
		confirm: async () => true,
	},
};
notices.length = 0;
const errorTurn = await handlers.turn_end({ outcome: "error" }, cmdCtx);
check("error turn does nothing", errorTurn === undefined && notices.length === 0);

const emptyCtx = {
	...cmdCtx,
	sessionManager: { buildSessionProjection: () => ({ entries: [] }), getBranch: () => [] },
};
notices.length = 0;
await commands["ctx"].handler("", emptyCtx);
check("ctx on an empty session notifies", notices.some((n) => n.message === "ctx: empty session"));
notices.length = 0;
await commands["prune"].handler("", emptyCtx);
check("prune with nothing eligible notifies", notices.some((n) => n.message.includes("nothing eligible")));
notices.length = 0;
await commands["unprune"].handler("", cmdCtx);
check("unprune with no record notifies", notices.some((n) => n.message.includes("no un-undone prune record")));

const cancelCtx = { ...cmdCtx, hasUI: true, ui: { ...cmdCtx.ui, confirm: async () => false } };
const branchBefore = smCmd.getBranch().length;
notices.length = 0;
await commands["prune"].handler("", cancelCtx);
check("prune cancel writes nothing", smCmd.getBranch().length === branchBefore && notices.length === 0);

notices.length = 0;
await commands["prune-config"].handler("", cmdCtx);
check("prune-config bare shows config without UI", notices.some((n) => n.message.includes("auto-prune:")));

let rendered = null;
let overlayClosed = false;
const overlayCtx = {
	...cmdCtx,
	mode: "tui",
	ui: {
		...cmdCtx.ui,
		custom: async (fn) => {
			const widget = fn(null, null, null, () => { overlayClosed = true; });
			rendered = widget.render(200);
			widget.handleInput("x");
		},
	},
};
notices.length = 0;
await commands["ctx"].handler("full", overlayCtx);
check("ctx full renders the overlay", Array.isArray(rendered) && rendered.some((l) => l.startsWith("ctx (full)")), rendered?.[0]);
check("any key closes the overlay", overlayClosed === true);

// valid config file so the next checks exercise validation, not JSON parsing
fs.writeFileSync(configFilePath, JSON.stringify({ protectTurns: 2, alertPercent: 60, autoPrune: false }));
const beforeInvalid = fs.readFileSync(configFilePath, "utf8");
notices.length = 0;
await commands["prune-config"].handler("protectTurns=999", cmdCtx);
check("prune-config rejects an out-of-range value without writing", notices.some((n) => n.type === "error" && n.message.includes("protectTurns")) && fs.readFileSync(configFilePath, "utf8") === beforeInvalid);

const resetCtx = { ...cmdCtx, hasUI: true, ui: { ...cmdCtx.ui, confirm: async () => false } };
const beforeReset = fs.readFileSync(configFilePath, "utf8");
notices.length = 0;
await commands["prune-config"].handler("reset", resetCtx);
check("prune-config reset cancel leaves the file unchanged", fs.readFileSync(configFilePath, "utf8") === beforeReset);

await commands["prune-config"].handler("alertPercent=null", cmdCtx);
notices.length = 0;
const settledTurn = await handlers.turn_end({ outcome: "completed" }, cmdCtx);
check("turn_end skips work when auto and alert are off", settledTurn === undefined && notices.length === 0);

// --- config wizard branches ---
let invalidStep = 0;
const invalidScript = [{ select: "Protect turns: 2" }, { input: "abc" }, { select: "Done" }];
const invalidWizardCtx = {
	...cmdCtx,
	hasUI: true,
	ui: {
		...cmdCtx.ui,
		select: async () => invalidScript[invalidStep++]?.select,
		input: async () => invalidScript[invalidStep++]?.input,
	},
};
const beforeInvalidWizard = fs.readFileSync(configFilePath, "utf8");
notices.length = 0;
await commands["prune-config"].handler("", invalidWizardCtx);
check(
	"wizard rejects non-numeric protect turns without writing",
	notices.some((n) => n.type === "error" && n.message.includes("protectTurns")) && fs.readFileSync(configFilePath, "utf8") === beforeInvalidWizard,
);

let autoStep = 0;
const autoScript = [{ select: "Auto-prune: off" }, { select: "On" }, { select: "Done" }];
const autoWizardCtx = {
	...cmdCtx,
	hasUI: true,
	ui: { ...cmdCtx.ui, select: async () => autoScript[autoStep++]?.select },
};
await commands["prune-config"].handler("", autoWizardCtx);
const autoConfig = JSON.parse(fs.readFileSync(configFilePath, "utf8"));
check("wizard enables auto-prune with safe defaults", autoConfig.autoPrune?.minReclaimableTokens === 15000 && autoConfig.autoPrune?.cooldownMinutes === 10);

// --- idle timer wiring ---
fs.writeFileSync(configFilePath, JSON.stringify({
	protectTurns: 2,
	alertPercent: null,
	autoPrune: { idleMinutes: 0.0001, minReclaimableTokens: 1, cooldownMinutes: 0 },
}));
const idleSession = tmpPath("pi-prune-extension-idle.jsonl");
fs.copyFileSync(join(TMPDIR, "pi-prune-fixture.jsonl"), idleSession);
const smIdle = SessionManager.open(idleSession);
const idleCtx = { ...cmdCtx, sessionManager: smIdle, isIdle: () => true };
notices.length = 0;
handlers.session_start({}, idleCtx);
handlers.agent_settled({}, idleCtx);
await new Promise((resolve) => setTimeout(resolve, 150));
check("idle timer arms and prunes after the agent settles", notices.some((n) => n.message.includes("auto-prune (idle)")) && collectPruneStats(smIdle.getBranch()).auto === 1);
handlers.agent_start({}, idleCtx);

// --- a discarded boundary batch must not burn the cooldown ---
fs.writeFileSync(configFilePath, JSON.stringify({
	protectTurns: 2,
	alertPercent: null,
	autoPrune: { reclaimablePercent: 1, minReclaimableTokens: 1, cooldownMinutes: 60 },
}));
const cooldownSession = tmpPath("pi-prune-extension-cooldown.jsonl");
fs.copyFileSync(join(TMPDIR, "pi-prune-fixture.jsonl"), cooldownSession);
const smCooldown = SessionManager.open(cooldownSession);
const cooldownCtx = { ...cmdCtx, sessionManager: smCooldown, getContextUsage: () => ({ tokens: 1000, contextWindow: 200000, percent: 0 }) };
handlers.session_start({}, cooldownCtx);
notices.length = 0;
const firstAttempt = await handlers.turn_end({ outcome: "completed" }, cooldownCtx);
// Deliberately drop the drafts: this is what pi does when it rejects a batch.
const secondAttempt = await handlers.turn_end({ outcome: "completed" }, cooldownCtx);
check(
	"discarded batch does not burn the cooldown",
	firstAttempt?.entries?.length > 1 && secondAttempt?.entries?.length > 1,
	`first=${firstAttempt?.entries?.length ?? 0} second=${secondAttempt?.entries?.length ?? 0}`,
);

// --- protectRounds: context trigger prunes in the middle of a single prompt ---
const smRounds = SessionManager.inMemory();
smRounds.appendMessage({ role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 });
for (let n = 1; n <= 4; n++) {
	smRounds.appendMessage({
		role: "assistant", content: [{ type: "toolCall", id: `c${n}`, name: "bash", arguments: { command: "ls" } }],
		api: "test", provider: "test", model: "test-model", stopReason: "toolUse", timestamp: n * 2,
		usage: { input: 40000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 40000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	});
	smRounds.appendMessage({ role: "toolResult", toolCallId: `c${n}`, toolName: "bash", content: [{ type: "text", text: `${n}`.repeat(4000) }], isError: false, timestamp: n * 2 + 1 });
}
const roundsCtx = { ...cmdCtx, sessionManager: smRounds, getContextUsage: () => ({ tokens: 40000, contextWindow: 200000, percent: 20 }) };
const roundsRaw = { protectTurns: 1, alertPercent: null, autoPrune: { contextPercent: 15, minReclaimableTokens: 1, cooldownMinutes: 0 } };
fs.writeFileSync(configFilePath, JSON.stringify(roundsRaw));
handlers.session_start({}, roundsCtx);
check("without protectRounds a long prompt is not pruned", (await handlers.turn_end({ outcome: "completed" }, roundsCtx)) === undefined);
await commands["prune-config"].handler("protectRounds=2", roundsCtx);
const roundsTurn = await handlers.turn_end({ outcome: "completed" }, roundsCtx);
check("protectRounds prunes old rounds mid-prompt", roundsTurn?.entries?.filter((d) => d.type === "context_edit").length === 2, `entries=${roundsTurn?.entries?.length ?? 0}`);
for (const draft of roundsTurn?.entries ?? []) {
	if (draft.type === "custom") smRounds.appendCustomEntry(draft.customType, draft.data);
	else smRounds.appendContextEdit(draft.targetId, draft.replacement);
}
const roundTexts = smRounds.buildSessionProjection().entries.flatMap((p) => p.messages).filter((m) => m.role === "toolResult").map((m) => JSON.stringify(m.content));
check("only the newest rounds keep their output", roundTexts.map((t) => t.includes("elided by /prune")).join() === "true,true,false,false", roundTexts.map((t) => t.length).join());
check("already pruned rounds are not pruned again", (await handlers.turn_end({ outcome: "completed" }, roundsCtx)) === undefined);

let roundsStep = 0;
const roundsScript = [{ select: "Protect rounds: 2" }, { input: "off" }, { select: "Done" }];
await commands["prune-config"].handler("", {
	...roundsCtx,
	hasUI: true,
	ui: { ...cmdCtx.ui, select: async () => roundsScript[roundsStep++]?.select, input: async () => roundsScript[roundsStep++]?.input },
});
check("wizard turns protectRounds off", JSON.parse(fs.readFileSync(configFilePath, "utf8")).protectRounds === null);

// --- plan cache ---
const cacheSession = tmpPath("pi-prune-extension-cache.jsonl");
fs.copyFileSync(join(TMPDIR, "pi-prune-fixture.jsonl"), cacheSession);
const smCache = SessionManager.open(cacheSession);
let projections = 0;
const countingSm = {
	getBranch: () => smCache.getBranch(),
	getEntry: (id) => smCache.getEntry(id),
	buildSessionProjection: () => { projections++; return smCache.buildSessionProjection(); },
	appendContextEdit: (targetId, replacement) => smCache.appendContextEdit(targetId, replacement),
	appendCustomEntry: (customType, data) => smCache.appendCustomEntry(customType, data),
};
const cacheCtx = { ...cmdCtx, sessionManager: countingSm, ui: { ...cmdCtx.ui, custom: async () => {} } };
handlers.session_start({}, cacheCtx);
// /ctx builds one projection itself, then collectPlan builds one on a cache miss.
// A cache hit therefore costs exactly one projection instead of two.
projections = 0;
await commands["ctx"].handler("", cacheCtx);
const coldCost = projections;
projections = 0;
await commands["ctx"].handler("", cacheCtx);
const warmCost = projections;
check("unchanged session reuses the cached plan", coldCost === 2 && warmCost === 1, `cold=${coldCost} warm=${warmCost}`);
await commands["prune-config"].handler("protectTurns=3", cacheCtx);
projections = 0;
await commands["ctx"].handler("", cacheCtx);
check("config change invalidates the cached plan", projections === 2, `projections=${projections}`);
await commands["prune"].handler("", cacheCtx);
projections = 0;
await commands["ctx"].handler("", cacheCtx);
check("prune invalidates the cached plan", projections === 2, `projections=${projections}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
