/**
 * Harness tests: run the actual extension module (src/index.ts) against a fake
 * ExtensionAPI/ctx built on top of the real SessionManager. Verifies the full
 * command flow — picker, confirmation, backup, rewrite, reload, leaf settle —
 * without a TUI.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import { cleanup, tempDir } from "./helpers.ts";
import * as extensionModule from "../src/index.ts";

const extensionFactory = extensionModule.default as unknown as (api: unknown) => void;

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
	return { role: "user", content: text, timestamp: 1 };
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
		timestamp: 1,
	};
}

interface NotifyCall {
	message: string;
	type: string | undefined;
}

interface FakeOptions {
	sm: SessionManager;
	pick?: (title: string, options: string[]) => string | undefined;
	confirmResult?: boolean;
	cancelSwitch?: boolean;
}

/**
 * Fake pi ExtensionAPI + command ctx. switchSession/navigateTree mimic pi's
 * documented behavior: switch reopens the file (leaf = last file entry),
 * navigateTree positions before user messages (restoring their text) and on
 * non-user entries.
 */
function setupFakePi(opts: FakeOptions) {
	const notifications: NotifyCall[] = [];
	const registrations: { name: string; handler: (args: string, ctx: unknown) => Promise<void> }[] = [];

	const api = {
		on: () => () => {},
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			registrations.push({ name, handler: def.handler });
		},
	};
	extensionFactory(api);
	assert.equal(registrations.length, 1);
	assert.equal(registrations[0]!.name, "delete-message");

	let current = opts.sm;

	const makeCtx = (sm: SessionManager) => ({
		ui: {
			select: async (_title: string, options: string[]) => Promise.resolve(opts.pick?.(_title, options)),
			confirm: async () => Promise.resolve(opts.confirmResult ?? true),
			notify: (message: string, type?: "info" | "warning" | "error") => {
				notifications.push({ message, type });
			},
		},
		hasUI: true,
		isIdle: () => true,
		sessionManager: {
			getSessionFile: () => sm.getSessionFile(),
			getEntries: () => sm.getEntries(),
			getBranch: () => sm.getBranch(),
			getLeafId: () => sm.getLeafId(),
		},
		waitForIdle: async () => {},
		switchSession: async (path: string, options?: { withSession?: (ctx: unknown) => Promise<void> }) => {
			if (opts.cancelSwitch) return { cancelled: true };
			const reloaded = SessionManager.open(path);
			current = reloaded;
			await options?.withSession?.(makeCtx(reloaded));
			return { cancelled: false };
		},
		navigateTree: async (targetId: string, _options?: { summarize?: boolean }) => {
			const entry = current.getEntry(targetId);
			assert.ok(entry, "navigateTree target must exist");
			const isUser =
				entry.type === "message" &&
				(entry as unknown as { message?: { role?: string } }).message?.role === "user";
			const newLeaf = isUser ? entry.parentId : entry.id;
			if (newLeaf === null) (current as unknown as { resetLeaf(): void }).resetLeaf();
			else (current as unknown as { branch(id: string): void }).branch(newLeaf);
			return { cancelled: false };
		},
	});

	return {
		notifications,
		handler: registrations[0]!.handler,
		makeCtx,
		get current() {
			return current;
		},
	};
}

function buildLinearSession(dir: string) {
	const sm = SessionManager.create(dir, dir);
	sm.appendMessage(user("first question"));
	sm.appendMessage(assistant("first answer"));
	const u2 = sm.appendMessage(user("second question"));
	sm.appendMessage(assistant("second answer"));
	sm.appendMessage(user("third question"));
	const a3 = sm.appendMessage(assistant("third answer"));
	return { sm, u2, a3 };
}

test("command flow: picker starts at the newest message, numbering stays chronological", async () => {
	const dir = tempDir();
	try {
		const { sm, u2, a3 } = buildLinearSession(dir);
		const file = sm.getSessionFile()!;
		let seenOptions: string[] = [];
		const fake = setupFakePi({
			sm,
			pick: (_title, options) => {
				seenOptions = options;
				return options.find((o) => o.includes(`(${u2})`));
			},
		});

		await fake.handler("", fake.makeCtx(sm));

		// newest first: the very first option is the last message of the session
		assert.equal(seenOptions.length, 6);
		assert.ok(seenOptions[0]!.includes(`(${a3})`), `first option was: ${seenOptions[0]}`);
		// numbering stays chronological: #6 (newest) down to #1 (oldest)
		assert.ok(seenOptions[0]!.startsWith("#6 "), `first option was: ${seenOptions[0]}`);
		assert.ok(seenOptions[5]!.startsWith("#1 "), `last option was: ${seenOptions[5]}`);

		// and the rest of the flow still works end to end

		// file rewritten: u2 + descendants gone
		const ids = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((l) => (JSON.parse(l) as { id?: string }).id ?? "header");
		assert.equal(ids.length, 3); // header + u1 + a1
		// backup created
		const backups = readdirSync(dir).filter((f) => f.endsWith(".bak"));
		assert.equal(backups.length, 1);
		// reloaded manager has the right leaf (a1: parent of deleted u2)
		assert.equal(fake.current.getLeafId(), sm.getEntry(u2)!.parentId);
		// notify mentions the count and the backup
		const last = fake.notifications[fake.notifications.length - 1]!;
		assert.ok(last.message.startsWith("Deleted 4 entries"), `got: ${last.message}`);
		assert.ok(last.message.includes("Backup:"));
	} finally {
		cleanup(dir);
	}
});

test("command flow: /delete-message <id> without picker", async () => {
	const dir = tempDir();
	try {
		const { sm, u2 } = buildLinearSession(dir);
		const fake = setupFakePi({ sm });
		await fake.handler(u2, fake.makeCtx(sm));
		assert.equal(fake.current.getEntryCount(), 2);
		assert.equal(fake.current.getLeafId(), sm.getEntry(u2)!.parentId);
	} finally {
		cleanup(dir);
	}
});

test("command flow: /delete-message last deletes the tail", async () => {
	const dir = tempDir();
	try {
		const { sm } = buildLinearSession(dir);
		const fake = setupFakePi({ sm });
		await fake.handler("last", fake.makeCtx(sm));
		assert.equal(fake.current.getEntryCount(), 5);
		assert.ok(fake.notifications[fake.notifications.length - 1]!.message.startsWith("Deleted 1 entry"));
	} finally {
		cleanup(dir);
	}
});

test("command flow: declining the confirm leaves the file untouched", async () => {
	const dir = tempDir();
	try {
		const { sm, u2 } = buildLinearSession(dir);
		const before = readFileSync(sm.getSessionFile()!, "utf8");
		const fake = setupFakePi({ sm, confirmResult: false });
		await fake.handler(u2, fake.makeCtx(sm));
		assert.equal(readFileSync(sm.getSessionFile()!, "utf8"), before);
		assert.equal(fake.notifications.length, 0);
		assert.equal(sm.getEntryCount(), 6);
	} finally {
		cleanup(dir);
	}
});

test("command flow: cancelled reload warns loudly but the file is rewritten", async () => {
	const dir = tempDir();
	try {
		const { sm, u2 } = buildLinearSession(dir);
		const fake = setupFakePi({ sm, cancelSwitch: true });
		await fake.handler(u2, fake.makeCtx(sm));
		// file rewritten on disk…
		assert.equal(SessionManager.open(sm.getSessionFile()!).getEntryCount(), 2);
		// …but the user was told to reload
		const last = fake.notifications[fake.notifications.length - 1]!;
		assert.equal(last.type, "error");
		assert.ok(last.message.includes("/resume"), `got: ${last.message}`);
	} finally {
		cleanup(dir);
	}
});

test("command flow: cross-branch deletion keeps the current position", async () => {
	const dir = tempDir();
	try {
		const sm = SessionManager.create(dir, dir);
		sm.appendMessage(user("question"));
		const a1 = sm.appendMessage(assistant("answer"));
		const u2a = sm.appendMessage(user("explore A"));
		sm.appendMessage(assistant("result A"));
		sm.branch(a1);
		sm.appendMessage(user("explore B"));
		const a2b = sm.appendMessage(assistant("result B"));

		const fake = setupFakePi({ sm });
		await fake.handler(u2a, fake.makeCtx(sm));

		// position stayed on branch B
		assert.equal(fake.current.getLeafId(), a2b);
		assert.equal(fake.current.getEntryCount(), 4);
	} finally {
		cleanup(dir);
	}
});

test("command flow: deleting the current root in a multi-root session positions before the remaining root", async () => {
	const dir = tempDir();
	try {
		const sm = SessionManager.create(dir, dir);
		const u1 = sm.appendMessage(user("root one"));
		sm.appendMessage(assistant("answer one"));
		sm.resetLeaf();
		const u2 = sm.appendMessage(user("root two")); // second root
		sm.appendMessage(assistant("answer two"));

		// delete the root the session currently sits inside: desired position is
		// "before any entry", but the file still holds root one — settleLeaf must
		// navigate to the remaining root user message (which in pi means leaf null)
		const fake = setupFakePi({ sm });
		await fake.handler(u2, fake.makeCtx(sm));

		assert.equal(fake.current.getEntryCount(), 2);
		assert.equal(fake.current.getLeafId(), null);
	} finally {
		cleanup(dir);
	}
});

test("command flow: desired position is a user message while the file tail is another branch", async () => {
	const dir = tempDir();
	try {
		// Branch A holds the current position; branch B was appended later, so the
		// file tail is on B. Deleting A's assistant leaf wants the position on the
		// user message before it — but pi's navigateTree positions *before* user
		// messages, so the extension lands there and says so.
		const sm = SessionManager.create(dir, dir);
		sm.appendMessage(user("q1"));
		const a1 = sm.appendMessage(assistant("r1"));
		sm.appendMessage(user("qA"));
		const aA = sm.appendMessage(assistant("rA"));
		sm.branch(a1); // branch B (later in file order)
		sm.appendMessage(user("qB"));
		sm.appendMessage(assistant("rB"));
		sm.branch(aA); // position back on branch A's leaf

		const fake = setupFakePi({ sm });
		await fake.handler(aA, fake.makeCtx(sm));

		// desired leaf was qA (a user message) ≠ loaded tail (rB); pi navigated
		// to qA which positions before it (leaf = r1).
		assert.equal(fake.current.getLeafId(), a1);
		const last = fake.notifications[fake.notifications.length - 1]!;
		assert.ok(last.message.includes("resubmit"), `got: ${last.message}`);
		assert.ok(existsSync(sm.getSessionFile()!));
	} finally {
		cleanup(dir);
	}
});
