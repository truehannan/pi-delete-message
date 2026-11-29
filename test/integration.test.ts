/**
 * Integration tests: rewrite a session file produced by the real pi
 * SessionManager, reopen it with SessionManager.open() and verify that entries,
 * leaf position and model context match the deletion plan.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import { applyDeletion, planDeletion } from "../src/core.ts";
import { cleanup, tempDir } from "./helpers.ts";

function testUsage(): Usage {
	return {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1735689600000 };
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		usage: testUsage(),
		stopReason: "stop",
		timestamp: 1735689600000,
	};
}

function contextText(messages: { role: string; content?: unknown; summary?: unknown }[]): string {
	return messages
		.map((m) => {
			if (typeof m.summary === "string") return m.summary; // compactionSummary
			if (typeof m.content === "string") return m.content;
			if (Array.isArray(m.content)) {
				return m.content
					.map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : ""))
					.join("");
			}
			return m.content === undefined ? "" : String(m.content);
		})
		.join("|");
}

test("end-to-end: linear session, delete a middle message, reload with SessionManager", () => {
	const dir = tempDir();
	try {
		const sm = SessionManager.create(dir, dir);
		const u1 = sm.appendMessage(user("first question"));
		sm.appendMessage(assistant("first answer"));
		const u2 = sm.appendMessage(user("second question"));
		sm.appendMessage(assistant("second answer"));
		sm.appendMessage(user("third question"));
		const a3 = sm.appendMessage(assistant("third answer"));
		const file = sm.getSessionFile()!;

		const content = readFileSync(file, "utf8");
		const plan = planDeletion(content, u2, a3);
		assert.equal(plan.deleteCount, 4);
		assert.equal(plan.newLeafId, sm.getEntry(u2)!.parentId);

		applyDeletion(file, plan);

		const reloaded = SessionManager.open(file);
		assert.equal(reloaded.getSessionId(), sm.getSessionId(), "session id preserved");
		assert.equal(reloaded.getCwd(), dir, "cwd preserved");
		const ids = reloaded.getEntries().map((e) => e.id);
		assert.equal(ids.length, 2);
		assert.ok(ids.includes(u1));
		assert.equal(reloaded.getLeafId(), plan.loadedLeafId);

		const ctx = reloaded.buildSessionContext();
		assert.equal(contextText(ctx.messages), "first question|first answer");
	} finally {
		cleanup(dir);
	}
});

test("end-to-end: delete another branch, current branch untouched", () => {
	const dir = tempDir();
	try {
		const sm = SessionManager.create(dir, dir);
		const u1 = sm.appendMessage(user("question"));
		const a1 = sm.appendMessage(assistant("answer"));
		const u2a = sm.appendMessage(user("explore A"));
		sm.appendMessage(assistant("result A"));
		sm.branch(a1); // jump back to the answer and start branch B
		const u2b = sm.appendMessage(user("explore B"));
		const a2b = sm.appendMessage(assistant("result B"));
		const file = sm.getSessionFile()!;

		const content = readFileSync(file, "utf8");
		const plan = planDeletion(content, u2a, a2b);
		assert.equal(plan.deleteCount, 2);
		assert.equal(plan.newLeafId, a2b);

		applyDeletion(file, plan);

		const reloaded = SessionManager.open(file);
		const ctx = reloaded.buildSessionContext();
		// branch B is the conversation now, branch A gone
		assert.equal(contextText(ctx.messages), "question|answer|explore B|result B");
		// pi loads the last file entry as the leaf — extension then keeps it (=== desired)
		assert.equal(reloaded.getLeafId(), a2b);
	} finally {
		cleanup(dir);
	}
});

test("end-to-end: deleting the current branch rewinds across a surviving sibling branch", () => {
	const dir = tempDir();
	try {
		const sm = SessionManager.create(dir, dir);
		const u1 = sm.appendMessage(user("question"));
		const a1 = sm.appendMessage(assistant("answer"));
		sm.appendMessage(user("explore A"));
		sm.appendMessage(assistant("result A"));
		sm.branch(a1);
		const u2b = sm.appendMessage(user("explore B"));
		const a2b = sm.appendMessage(assistant("result B"));
		const file = sm.getSessionFile()!;

		const plan = planDeletion(readFileSync(file, "utf8"), u2b, a2b);
		assert.equal(plan.deleteCount, 2);
		assert.equal(plan.newLeafId, a1);

		applyDeletion(file, plan);

		const reloaded = SessionManager.open(file);
		// raw load lands on the end of branch A (last file entry)…
		assert.equal(reloaded.getLeafId(), plan.loadedLeafId);
		// …and the branch-B deletion left branch A intact
		assert.equal(contextText(reloaded.buildSessionContext().messages), "question|answer|explore A|result A");
	} finally {
		cleanup(dir);
	}
});

test("end-to-end: deleting before a compaction removes the compaction too", () => {
	const dir = tempDir();
	try {
		const sm = SessionManager.create(dir, dir);
		const u1 = sm.appendMessage(user("old question"));
		const a1 = sm.appendMessage(assistant("old answer"));
		const u2 = sm.appendMessage(user("kept question"));
		const a2 = sm.appendMessage(assistant("kept answer"));
		sm.appendCompaction("Summary of old stuff", a1, 5000);
		const u3 = sm.appendMessage(user("after compaction"));
		const a3 = sm.appendMessage(assistant("after answer"));
		const file = sm.getSessionFile()!;

		// sanity: compaction participates in context
		assert.ok(
			reloadedContextText(sm).includes("Summary of old stuff"),
			"compaction summary should be in the context",
		);

		const plan = planDeletion(readFileSync(file, "utf8"), u2, a3);
		// u2, a2, compaction, u3, a3 all go; the summary's subtree is gone
		assert.equal(plan.deleteCount, 5);
		assert.equal(plan.newLeafId, a1);

		applyDeletion(file, plan);

		const reloaded = SessionManager.open(file);
		assert.equal(reloaded.getLeafId(), a1);
		const text = contextText(reloaded.buildSessionContext().messages);
		assert.equal(text, "old question|old answer");
		assert.ok(!text.includes("Summary"), "no compaction summary remains");
	} finally {
		cleanup(dir);
	}
});

function reloadedContextText(sm: SessionManager): string {
	return contextText(sm.buildSessionContext().messages);
}

test("end-to-end: usage and custom entries on the kept path survive and stay out of context", () => {
	const dir = tempDir();
	try {
		const sm = SessionManager.create(dir, dir);
		sm.appendMessage(user("q"));
		sm.appendUsage("cache_warm", "anthropic", "claude-test", testUsage());
		sm.appendCustomEntry("my-ext", { hello: 1 });
		sm.appendMessage(assistant("r"));
		const u2 = sm.appendMessage(user("drop me"));
		const a2 = sm.appendMessage(assistant("dropped answer"));
		const file = sm.getSessionFile()!;

		const plan = planDeletion(readFileSync(file, "utf8"), u2, a2);
		assert.equal(plan.deleteCount, 2);
		applyDeletion(file, plan);

		const reloaded = SessionManager.open(file);
		const types = reloaded.getEntries().map((e) => e.type);
		assert.deepEqual(types, ["message", "usage", "custom", "message"]);
		assert.equal(contextText(reloaded.buildSessionContext().messages), "q|r");
	} finally {
		cleanup(dir);
	}
});

test("end-to-end: multi-root session, delete one root", () => {
	const dir = tempDir();
	try {
		const sm = SessionManager.create(dir, dir);
		const u1 = sm.appendMessage(user("root one"));
		sm.appendMessage(assistant("answer one"));
		sm.resetLeaf(); // start a second root (like re-editing the first message)
		const u2 = sm.appendMessage(user("root two"));
		const a2 = sm.appendMessage(assistant("answer two"));
		const file = sm.getSessionFile()!;

		const plan = planDeletion(readFileSync(file, "utf8"), u1, a2);
		assert.equal(plan.deleteCount, 2); // root one + its answer
		// the current position lives on the second root, which survives — it stays
		assert.equal(plan.newLeafId, a2);

		applyDeletion(file, plan);

		const reloaded = SessionManager.open(file);
		assert.deepEqual(
			reloaded.getEntries().map((e) => e.id),
			[u2, a2],
		);
		assert.equal(reloaded.getLeafId(), a2);
		assert.equal(contextText(reloaded.buildSessionContext().messages), "root two|answer two");
	} finally {
		cleanup(dir);
	}
});

test("deleting the whole session leaves an empty, reopenable session", () => {
	const dir = tempDir();
	try {
		const sm = SessionManager.create(dir, dir);
		const u1 = sm.appendMessage(user("everything"));
		const a1 = sm.appendMessage(assistant("goes"));
		const file = sm.getSessionFile()!;

		const plan = planDeletion(readFileSync(file, "utf8"), u1, a1);
		assert.equal(plan.deleteCount, 2);
		assert.equal(plan.newLeafId, null);
		applyDeletion(file, plan);

		const reloaded = SessionManager.open(file);
		assert.equal(reloaded.getEntryCount(), 0);
		assert.equal(reloaded.getLeafId(), null);
		assert.deepEqual(reloaded.buildSessionContext().messages, []);
		// the session is still usable: appending starts a new root
		const fresh = reloaded.appendMessage(user("fresh start"));
		assert.equal(reloaded.getEntry(fresh)!.parentId, null);
	} finally {
		cleanup(dir);
	}
});
