/**
 * Regression: pruning must never remove a message or leave an assistant
 * message empty.
 *
 * pi records mid-conversation system messages that patch the prompt and tool
 * list. Anthropic rejects a system message unless the message before it is a
 * user message or a tool result. An "episode drop" once removed the tiny
 * toolResult directly before such a system message, so the system message
 * followed an assistant text message and every request returned 400.
 *
 * Run: node test/system-adjacency-e2e.mjs
 */
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { SessionManager, convertToLlm } from "@earendil-works/pi-coding-agent";
import { buildAnalysis, buildPrunePlan, applyPrunePlan, applyUnprune, findLatestPruneRecord } from "../extensions/pi-prune.ts";

let pass = 0, fail = 0;
const check = (name, cond, extra = "") => {
	if (cond) { pass++; console.log(`PASS ${name}${extra ? " — " + extra : ""}`); }
	else { fail++; console.log(`FAIL ${name}${extra ? " — " + extra : ""}`); }
};

// --- synthetic session ---------------------------------------------------
const big = (n) => "x".repeat(n);
let counter = 0;
let parent = null;
const entries = [];
const push = (e) => {
	const entry = { id: `adj${String(++counter).padStart(4, "0")}`, parentId: parent, timestamp: new Date(Date.UTC(2026, 11, 16, 12, 0, entries.length)).toISOString(), ...e };
	parent = entry.id;
	entries.push(entry);
	return entry;
};
const msg = (message) => push({ type: "message", message });
const user = (text) => msg({ role: "user", content: [{ type: "text", text }] });
const assistant = (content) => msg({ role: "assistant", content });
const toolResult = (id, name, text) => msg({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }] });

push({ type: "session", version: 3, id: "adjacency-session", cwd: "/tmp" });
msg({ role: "system", content: "", sections: { preamble: "You are a test fixture system prompt. ".repeat(10) } });

// Turn 1: tiny tool result directly before a mid-conversation system message.
user("turn 1");
assistant([{ type: "toolCall", id: "c_enable", name: "subagents_enable", arguments: { name: "subagent" } }]);
const episodeResult = toolResult("c_enable", "subagents_enable", "Enabled: subagent. If your tool list includes subagent, use it.");
const systemPatch = msg({
	role: "system",
	content: "",
	sections: { tools: "<tools>\n- bash\n- subagent: Delegate focused work to child agents.\n</tools>" },
	toolsAdded: [{ name: "subagent", description: "Delegate focused work to child agents." }],
});
assistant([{ type: "text", text: "ok" }]);

// Turn 2: thinking-only assistant that pruning strips.
user("turn 2");
const thinkingOnly = assistant([{ type: "thinking", thinking: "t" + big(900) }]);

// Turns 3-5: age everything past the protect window.
for (const label of ["turn 3", "turn 4", "turn 5"]) {
	user(label);
	assistant([{ type: "text", text: "ok" }]);
}

const TMP = join(os.tmpdir(), "pi-prune-system-adjacency.jsonl");
fs.writeFileSync(TMP, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");

// --- wire-order helpers (mirror pi's Anthropic adapter) ------------------
// System messages queue and flush before the next assistant message that has
// content. Empty assistant messages and blank user messages are skipped.
function wireMessages(messages) {
	const out = [];
	let pending = [];
	const flush = () => { out.push(...pending); pending = []; };
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		if (m.role === "system") {
			const sections = Object.values(m.sections ?? {}).some(Boolean);
			const toolChanges = (m.toolsAdded?.length ?? 0) + (m.toolsRemoved?.length ?? 0) > 0;
			if (sections || toolChanges || String(m.content ?? "").trim().length > 0) pending.push({ role: "system" });
		} else if (m.role === "user") {
			const blocks = typeof m.content === "string"
				? (m.content.trim().length > 0 ? ["text"] : [])
				: (m.content ?? []).filter((b) => b.type !== "text" || b.text.trim().length > 0);
			if (blocks.length === 0) continue;
			out.push({ role: "user", blocks });
		} else if (m.role === "assistant") {
			const blocks = [];
			for (const b of m.content ?? []) {
				if (b.type === "text" && b.text.trim().length > 0) blocks.push("text");
				else if (b.type === "thinking" && (b.thinking.trim().length > 0 || b.thinkingSignature)) blocks.push("thinking");
				else if (b.type === "toolCall") blocks.push("tool_use");
			}
			if (blocks.length === 0) continue;
			flush();
			out.push({ role: "assistant", blocks });
		} else if (m.role === "toolResult") {
			let j = i;
			let count = 0;
			while (j < messages.length && messages[j].role === "toolResult") { count++; j++; }
			i = j - 1;
			out.push({ role: "user", blocks: Array.from({ length: count }, () => "tool_result") });
		}
	}
	flush();
	return out;
}

function systemAdjacencyViolations(wire) {
	const bad = [];
	for (let i = 1; i < wire.length; i++) {
		if (wire[i].role !== "system") continue;
		const prev = wire[i - 1];
		if (prev.role !== "user") bad.push(`${i}: system after ${prev.role}(${(prev.blocks ?? []).map((b) => (typeof b === "string" ? b : b.type)).join(",")})`);
	}
	return bad;
}

const rolesOf = (wire) => wire.map((m) => m.role);

// --- baseline: the transcript before any prune is already ordered --------
const sm0 = SessionManager.open(TMP);
const wireBefore = wireMessages(convertToLlm(sm0.buildSessionProjection().messages));
check("baseline has zero system adjacency violations", systemAdjacencyViolations(wireBefore).length === 0, systemAdjacencyViolations(wireBefore).join("; "));
check("baseline system message follows a tool result", wireBefore.some((m, i) => m.role === "system" && i > 0 && wireBefore[i - 1].blocks?.includes("tool_result")));

// --- prune ---------------------------------------------------------------
const sm = SessionManager.open(TMP);
const proj0 = sm.buildSessionProjection();
const analysis = buildAnalysis(proj0);
const plan = buildPrunePlan(analysis, (id) => sm.getEntry(id)?.message?.content, (id) => proj0.entries.find((p) => p.sourceEntry.id === id)?.messages?.[0]?.content);

check("episode result is collected", analysis.reclaimable.episodes.some((e) => e.result.entryId === episodeResult.id), `${analysis.reclaimable.episodes.length}`);
check("thinking-only assistant is collected", analysis.reclaimable.thinking.some((i) => i.entryId === thinkingOnly.id), `${analysis.reclaimable.thinking.length}`);
check("episode result is stubbed, not removed", plan.edits.some((e) => e.targetId === episodeResult.id && e.kind === "episode-stub" && e.replacement !== null));
check("no edit removes a message", plan.edits.every((e) => e.replacement !== null && e.replacement.content !== undefined));
check("no edit empties a message", plan.edits.every((e) => typeof e.replacement.content === "string" || e.replacement.content.length > 0));
const result = applyPrunePlan(sm, plan);
check("all edits applied", result.failed === 0 && result.applied === plan.edits.length, `${result.applied}/${plan.edits.length}`);

const proj1 = sm.buildSessionProjection();
const wireAfter = wireMessages(convertToLlm(proj1.messages));
check("prune writes no system adjacency violation", systemAdjacencyViolations(wireAfter).length === 0, systemAdjacencyViolations(wireAfter).join("; "));
check("wire message roles are unchanged by prune", JSON.stringify(rolesOf(wireAfter)) === JSON.stringify(rolesOf(wireBefore)), `${wireBefore.length} vs ${wireAfter.length}`);
check("episode result still projects", proj1.entries.some((p) => p.sourceEntry.id === episodeResult.id && p.messages.length === 1));
check("system patch still projects after the result", proj1.entries.some((p) => p.sourceEntry.id === systemPatch.id && p.messages[0]?.role === "system"));
const strippedThinking = proj1.entries.find((p) => p.sourceEntry.id === thinkingOnly.id)?.messages?.[0]?.content ?? [];
check(
	"thinking-only assistant keeps a placeholder block",
	Array.isArray(strippedThinking) && strippedThinking.length === 1 && strippedThinking[0].type === "text" && strippedThinking[0].text.includes("elided by /prune"),
	JSON.stringify(strippedThinking).slice(0, 120),
);

// --- control: the old drop behavior trips the same validator -------------
const sm2 = SessionManager.open(TMP);
sm2.appendContextEdit(episodeResult.id, null);
sm2.appendContextEdit(thinkingOnly.id, { content: [] });
const wireOld = wireMessages(convertToLlm(sm2.buildSessionProjection().messages));
check("removing the result reproduces the 400 condition", systemAdjacencyViolations(wireOld).some((v) => v.includes("system after assistant(")), systemAdjacencyViolations(wireOld).join("; "));

// --- unprune restores the originals --------------------------------------
const record = findLatestPruneRecord(sm.getBranch());
const undo = applyUnprune(sm, record);
check("unprune restores every edit", undo.failed === 0 && undo.restored === plan.edits.length, `${undo.restored}/${plan.edits.length}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
