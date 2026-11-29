import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	DeletionError,
	applyDeletion,
	describeEntry,
	entryPreview,
	entryRoleLabel,
	isDeletableMessage,
	planDeletion,
	singleLine,
} from "../src/core.ts";
import { assistantLine, cleanup, entryLine, messageLine, sessionContent, tempDir, toolResultLine, userLine } from "./helpers.ts";

/** Classic linear session: u1 → a1 → u2 → a2 → u3 → a3 */
function linearSession(): string {
	return sessionContent([
		userLine("u1", null, "first question"),
		assistantLine("a1", "u1", "first answer"),
		userLine("u2", "a1", "second question"),
		assistantLine("a2", "u2", "second answer"),
		userLine("u3", "a2", "third question"),
		assistantLine("a3", "u3", "third answer"),
	]);
}

test("deleting a middle message removes it and everything after", () => {
	const plan = planDeletion(linearSession(), "u2", "a3");
	assert.deepEqual([...plan.deletedIds].sort(), ["a2", "a3", "u2", "u3"]);
	assert.equal(plan.deleteCount, 4);
	assert.equal(plan.newLeafId, "a1");
	assert.equal(plan.targetParentId, "a1");
	assert.equal(plan.loadedLeafId, "a1");

	const kept = plan.keptLines.map((line) => JSON.parse(line));
	assert.equal(kept.length, 3);
	assert.equal(kept[0]!.type, "session");
	assert.deepEqual(
		kept.slice(1).map((e: { id: string }) => e.id),
		["u1", "a1"],
	);
});

test("deleting the current leaf keeps its parent as the new position", () => {
	const plan = planDeletion(linearSession(), "a3", "a3");
	assert.deepEqual([...plan.deletedIds], ["a3"]);
	assert.equal(plan.newLeafId, "u3");
	assert.equal(plan.loadedLeafId, "u3");
});

test("deleting an assistant message keeps its user prompt", () => {
	const plan = planDeletion(linearSession(), "a2", "a3");
	assert.deepEqual([...plan.deletedIds].sort(), ["a2", "a3", "u3"]);
	assert.equal(plan.newLeafId, "u2");
	assert.equal(plan.loadedLeafId, "u2");
});

test("deleting the root message empties the session", () => {
	const plan = planDeletion(linearSession(), "u1", "a3");
	assert.equal(plan.deleteCount, 6);
	assert.equal(plan.newLeafId, null);
	assert.equal(plan.loadedLeafId, null);
	assert.equal(plan.keptLines.length, 1); // header only
	assert.equal(JSON.parse(plan.keptLines[0]!).type, "session");
});

function branchySession(): string {
	// u1 → a1 → u2a → a2a   (branch A)
	//          └─ u2b → a2b (branch B, appended later, current leaf a2b)
	return sessionContent([
		userLine("u1", null, "question"),
		assistantLine("a1", "u1", "answer"),
		userLine("u2a", "a1", "explore A"),
		assistantLine("a2a", "u2a", "result A"),
		userLine("u2b", "a1", "explore B"),
		assistantLine("a2b", "u2b", "result B"),
	]);
}

test("deleting another branch keeps the current leaf", () => {
	const plan = planDeletion(branchySession(), "u2a", "a2b");
	assert.deepEqual([...plan.deletedIds].sort(), ["a2a", "u2a"]);
	assert.equal(plan.newLeafId, "a2b"); // current position untouched
	assert.equal(plan.loadedLeafId, "a2b");
	assert.equal(plan.deleteCount, 2);
});

test("deleting the current branch rewinds to the branch point", () => {
	const plan = planDeletion(branchySession(), "u2b", "a2b");
	assert.deepEqual([...plan.deletedIds].sort(), ["a2b", "u2b"]);
	assert.equal(plan.newLeafId, "a1");
	// file order after rewrite ends with branch A's leaf
	assert.equal(plan.loadedLeafId, "a2a");
});

test("deleting the branch point removes both branches", () => {
	const plan = planDeletion(branchySession(), "a1", "a2b");
	assert.equal(plan.deleteCount, 5); // a1, u2a, a2a, u2b, a2b
	assert.equal(plan.newLeafId, "u1");
	assert.equal(plan.loadedLeafId, "u1");
});

test("unknown target id is rejected", () => {
	assert.throws(() => planDeletion(linearSession(), "nope", "a3"), DeletionError);
});

test("current leaf outside the file falls back to the loaded leaf", () => {
	const plan = planDeletion(linearSession(), "u2", "not-in-file");
	assert.equal(plan.newLeafId, "a1"); // loadedLeaf after rewrite
});

test("null current leaf stays null", () => {
	const plan = planDeletion(linearSession(), "u2", null);
	assert.equal(plan.newLeafId, null);
});

test("unparseable and non-session lines are preserved verbatim", () => {
	const garbage = "{not json";
	const content = [
		userLine("u1", null, "q"),
		assistantLine("a1", "u1", "r"),
		"{not json",
		userLine("u2", "a1", "q2"),
		assistantLine("a2", "u2", "r2"),
	].join("\n");
	const plan = planDeletion(content, "u2", "a2");
	assert.equal(plan.deleteCount, 2);
	assert.ok(plan.keptLines.includes(garbage));
	const ids = plan.keptLines
		.map((l) => {
			try {
				return JSON.parse(l) as { id?: string };
			} catch {
				return undefined;
			}
		})
		.filter((e): e is { id: string } => e !== undefined)
		.map((e) => e.id);
	assert.deepEqual(ids, ["u1", "a1"]);
});

test("pre-existing orphans are tolerated, new orphans are impossible", () => {
	const content = sessionContent([
		userLine("u1", null, "q"),
		entryLine("message", "orphan", "ghost-parent", { message: { role: "user", content: "?" } }),
		assistantLine("a1", "u1", "r"),
	]);
	const plan = planDeletion(content, "a1", "a1");
	// orphan was already dangling before the edit — kept as is
	assert.ok(plan.keptIds.has("orphan"));
	assert.equal(plan.newLeafId, "u1");
});

test("compaction and branch summary entries delete as descendants", () => {
	const content = sessionContent([
		userLine("u1", null, "q"),
		assistantLine("a1", "u1", "r"),
		entryLine("compaction", "c1", "a1", { summary: "S", firstKeptEntryId: "u1", tokensBefore: 10 }),
		userLine("u2", "c1", "q2"),
		assistantLine("a2", "u2", "r2"),
		entryLine("branch_summary", "b1", "a2", { fromId: "x", summary: "S2" }),
	]);
	const plan = planDeletion(content, "u2", "b1");
	assert.deepEqual([...plan.deletedIds].sort(), ["a2", "b1", "u2"]);
	assert.equal(plan.newLeafId, "c1");
});

test("applyDeletion writes a backup and rewrites the file", () => {
	const dir = tempDir();
	try {
		const file = join(dir, "2025-01-01T00-00-00-000Z_session.jsonl");
		const original = linearSession();
		writeFileSync(file, original);

		const plan = planDeletion(original, "u2", "a3");
		const result = applyDeletion(file, plan);

		assert.ok(result.backupPath.startsWith(file + "."));
		assert.ok(result.backupPath.endsWith(".bak"));

		// backup has the original content
		assert.equal(readFileSync(result.backupPath, "utf8"), original);
		// file now has the kept lines only
		const rewritten = readFileSync(file, "utf8");
		const ids = rewritten
			.trim()
			.split("\n")
			.map((l) => (JSON.parse(l) as { id?: string }).id ?? "(header)");
		assert.deepEqual(ids, ["test-session-id", "u1", "a1"]);
		// planning the same deletion again fails: the target is gone
		assert.throws(() => planDeletion(rewritten, "u2", "a1"), DeletionError);
	} finally {
		cleanup(dir);
	}
});

test("applyDeletion keeps non-header lines when the header is missing", () => {
	const dir = tempDir();
	try {
		const file = join(dir, "session.jsonl");
		const original = [userLine("u1", null, "q"), assistantLine("a1", "u1", "r")].join("\n") + "\n";
		writeFileSync(file, original);
		const plan = planDeletion(original, "u1", "a1");
		applyDeletion(file, plan);
		assert.equal(readFileSync(file, "utf8"), "");
	} finally {
		cleanup(dir);
	}
});

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

test("isDeletableMessage accepts user, assistant and custom messages only", () => {
	const messageEntry = (role: string) =>
		JSON.parse(messageLine("x", null, role, "hi")) as never as import("../src/core.ts").TreeEntry;
	assert.equal(isDeletableMessage(messageEntry("user")), true);
	assert.equal(isDeletableMessage(messageEntry("assistant")), true);
	assert.equal(isDeletableMessage(messageEntry("system")), false);
	assert.equal(isDeletableMessage(messageEntry("toolResult")), false);
	const custom = JSON.parse(
		entryLine("custom_message", "x", null, { content: "hi", display: true, customType: "t" }),
	) as never as import("../src/core.ts").TreeEntry;
	assert.equal(isDeletableMessage(custom), true);
	const compaction = JSON.parse(
		entryLine("compaction", "x", null, { summary: "S", firstKeptEntryId: "y", tokensBefore: 1 }),
	) as never as import("../src/core.ts").TreeEntry;
	assert.equal(isDeletableMessage(compaction), false);
});

test("entryPreview handles strings, blocks, tool calls and empty content", () => {
	const previewOf = (entry: Record<string, unknown>) =>
		entryPreview(entry as never as import("../src/core.ts").TreeEntry);

	assert.equal(previewOf(JSON.parse(userLine("u1", null, "  hello   world "))), "hello world");
	assert.equal(previewOf(JSON.parse(assistantLine("a1", null, "answer text"))), "answer text");
	const toolCallOnly = JSON.parse(
		messageLine("a1", null, "assistant", [{ type: "toolCall", id: "c1", name: "bash" }]),
	);
	assert.equal(previewOf(toolCallOnly), "[tool call: bash]");
	const imageOnly = JSON.parse(messageLine("u1", null, "user", [{ type: "image", data: "x", mimeType: "image/png" }]));
	assert.equal(previewOf(imageOnly), "[image]");
	assert.equal(entryRoleLabel(JSON.parse(userLine("u1", null, "q")) as never), "user");
	assert.ok(singleLine("x".repeat(100), 10).length <= 10);
});

test("describeEntry marks other-branch entries", () => {
	const entry = JSON.parse(userLine("u1", null, "some question text")) as never as import("../src/core.ts").TreeEntry;
	const onBranch = describeEntry(entry, 1, true);
	const offBranch = describeEntry(entry, 1, false);
	assert.ok(!onBranch.includes("[other branch]"));
	assert.ok(offBranch.includes("[other branch]"));
	assert.ok(onBranch.includes("#1"));
	assert.ok(onBranch.includes("(u1)"));
});
