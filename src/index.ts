/**
 * pi-delete-message — /delete-message
 *
 * Deletes a message from the session tree together with everything after it
 * (its whole subtree) — from the session file on disk and therefore from the
 * model context as well. Pi's SessionManager is append-only, so this extension
 * rewrites the session JSONL directly, takes a timestamped backup first, and
 * reloads the session in-process by switching to the same file.
 *
 * Usage:
 *   /delete-message              pick a message interactively (TUI)
 *   /delete-message <entryId>    delete a specific entry by id
 *   /delete-message last         delete the latest message and everything after it
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import {
	applyDeletion,
	describeEntry,
	entryPreview,
	entryRoleLabel,
	isDeletableMessage,
	planDeletion,
	singleLine,
	type DeletionPlan,
	type TreeEntry,
} from "./core.ts";

// Minimal structural view of the command context we need. The real type is
// ExtensionCommandContext from pi; interfaces are not assignable to loose
// record shapes, so we go through `unknown` once at the boundary.
interface CommandCtx {
	ui: {
		select(title: string, options: string[]): Promise<string | undefined>;
		confirm(title: string, message: string): Promise<boolean>;
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
	hasUI: boolean;
	isIdle(): boolean;
	sessionManager: {
		getSessionFile(): string | undefined;
		getEntries(): unknown[];
		getBranch(): { id: string }[];
		getLeafId(): string | null;
	};
	waitForIdle(): Promise<void>;
	switchSession(sessionPath: string, options?: {
		withSession?: (ctx: CommandCtx) => Promise<void>;
	}): Promise<{ cancelled: boolean }>;
	navigateTree(targetId: string, options?: { summarize?: boolean }): Promise<{ cancelled: boolean }>;
}

const toTreeEntry = (entry: unknown) => entry as TreeEntry;
const toCommandCtx = (ctx: unknown) => ctx as CommandCtx;

/** Cached for slash-command argument completion (no ctx available there). */
let completionsCache: { value: string; label: string; description: string }[] = [];

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		try {
			const entries = ctx.sessionManager.getEntries().map(toTreeEntry);
			completionsCache = entries
				.filter(isDeletableMessage)
				.reverse() // newest ids first: recent messages are the usual targets
				.map((entry) => ({
					value: entry.id,
					label: singleLine(entryPreview(entry), 40),
					description: `${entryRoleLabel(entry)} — deletes this message and everything after it`,
				}));
		} catch {
			completionsCache = [];
		}
	});

	pi.registerCommand("delete-message", {
		description: "Delete a message and the whole conversation after it (from history and context)",

		getArgumentCompletions: (prefix: string) => {
			const items = [
				{ value: "last", label: "last", description: "Delete the latest message and everything after it" },
				...completionsCache.map((c) => ({ value: c.value, label: c.label, description: c.description })),
			];
			const filtered = items.filter((item) => item.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},

		handler: async (args, ctx) => {
			const cmdCtx = toCommandCtx(ctx);
			try {
				await run(args.trim(), cmdCtx);
			} catch (error) {
				try {
					cmdCtx.ui.notify(`delete-message failed: ${errorMessage(error)}`, "error");
				} catch {
					/* ctx may be stale if the failure happened during session replacement */
				}
			}
		},
	});
}

async function run(args: string, ctx: CommandCtx): Promise<void> {
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!sessionFile || !existsSync(sessionFile)) {
		ctx.ui.notify("No persisted session file — nothing to delete.", "warning");
		return;
	}

	// Never rewrite the file while the agent (or compaction) may append to it.
	await ctx.waitForIdle();
	if (!ctx.isIdle()) {
		ctx.ui.notify("Session is still busy; try again when the agent is idle.", "warning");
		return;
	}

	const content = readFileSync(sessionFile, "utf8");
	const entries = ctx.sessionManager.getEntries().map(toTreeEntry);
	const deletable = entries.filter(isDeletableMessage);
	if (deletable.length === 0) {
		ctx.ui.notify("No deletable messages in this session.", "warning");
		return;
	}

	// Resolve the target message.
	const branchIds = new Set(ctx.sessionManager.getBranch().map((e) => e.id));
	let target: TreeEntry | undefined;
	if (args === "last") {
		for (let i = entries.length - 1; i >= 0; i--) {
			if (isDeletableMessage(entries[i]!)) {
				target = entries[i]!;
				break;
			}
		}
	} else if (args !== "") {
		target = deletable.find((entry) => entry.id === args);
		if (!target) {
			ctx.ui.notify(
				`No deletable message with id "${args}". Run /delete-message without arguments to pick one.`,
				"warning",
			);
			return;
		}
	} else {
		if (!ctx.hasUI) {
			ctx.ui.notify(
				"Interactive picking needs a UI. Use /delete-message <entryId> or /delete-message last.",
				"warning",
			);
			return;
		}
		// Newest first: the picker's cursor starts at the top, so the list begins
		// at the latest message and scrolls up toward older ones. Numbering stays
		// chronological (oldest = #1) so the numbers still read as positions in
		// the conversation.
		const ordered = [...deletable].reverse();
		const options = ordered.map((entry, position) => {
			const chronologicalIndex = deletable.length - position;
			return describeEntry(entry, chronologicalIndex, branchIds.has(entry.id));
		});
		const chosen = await ctx.ui.select("Delete which message? (newest first; everything after it is deleted too)", options);
		if (!chosen) return;
		target = ordered[options.indexOf(chosen)];
	}
	if (!target) {
		ctx.ui.notify("No message selected.", "info");
		return;
	}

	// Plan the rewrite against the real file content.
	const plan = planDeletion(content, target.id, ctx.sessionManager.getLeafId());

	// Confirm.
	if (ctx.hasUI) {
		const continueFrom =
			plan.targetParentId !== null
				? `the parent entry (${plan.targetParentId})`
				: "the very beginning of the session";
		const message = [
			`"${singleLine(entryPreview(target), 60)}" and everything after it will be deleted.`,
			``,
			`${plan.deleteCount} session entries are removed from disk; the model`,
			`context will no longer contain them. The conversation continues`,
			`from ${continueFrom}.`,
			``,
			`A timestamped backup of the session file is written first.`,
		].join("\n");
		const ok = await ctx.ui.confirm("Delete message and later conversation?", message);
		if (!ok) return;
	}

	// Backup + atomic rewrite.
	const { backupPath } = applyDeletion(sessionFile, plan);

	// Reload the session in-process by switching to the same file, then put
	// the leaf back where the deletion intends it. Everything from here on must
	// use the replacement context inside withSession.
	const result = await ctx.switchSession(sessionFile, {
		withSession: (ctx2) => settleLeaf(ctx2, plan, backupPath, target!),
	});

	if (result.cancelled) {
		// The file on disk was rewritten, but the in-memory session still has
		// the old tree. Appending now would create orphaned entries — warn loudly.
		ctx.ui.notify(
			"Session file was rewritten, but the reload was cancelled by another extension. " +
				"Run /resume on this session (or restart pi) before continuing, or new messages will attach to stale history.",
			"error",
		);
	}
}

/**
 * After the replacement session is loaded, move the leaf to the position the
 * deletion intends: the parent of the deleted message (when the deleted subtree
 * held the current position) or the previous position otherwise.
 */
async function settleLeaf(ctx: CommandCtx, plan: DeletionPlan, backupPath: string, target: TreeEntry): Promise<void> {
	try {
		const loaded = ctx.sessionManager.getLeafId();
		const desired = plan.newLeafId;

		if (desired === null) {
			if (loaded !== null) {
				// Everything the position referred to is gone (multi-root sessions).
				// Best effort: position before the first remaining root user message.
				const roots = ctx.sessionManager.getEntries().map(toTreeEntry).filter((e) => e.parentId === null);
				const firstUserRoot = roots.find(
					(e) => e.type === "message" && (e.message as { role?: string } | undefined)?.role === "user",
				);
				if (firstUserRoot) {
					await ctx.navigateTree(firstUserRoot.id, { summarize: false });
				}
			}
		} else if (desired !== loaded) {
			const desiredEntry = ctx.sessionManager.getEntries().map(toTreeEntry).find((e) => e.id === desired);
			const isUserMessage =
				desiredEntry?.type === "message" && (desiredEntry.message as { role?: string } | undefined)?.role === "user";
			// pi's tree navigation positions *before* a user message (it restores
			// the text into the editor). If the intended position is a user
			// message, this is the closest reachable state.
			await ctx.navigateTree(desired, { summarize: false });
			if (isUserMessage) {
				ctx.ui.notify(
					`Deleted ${countLabel(plan.deleteCount)}. Positioned before the preceding user message; its text is in the editor — resubmit or edit it. Backup: ${basename(backupPath)}`,
					"info",
				);
				return;
			}
		}

		ctx.ui.notify(
			`Deleted ${countLabel(plan.deleteCount)} (${entryRoleLabel(target)} message and everything after it). Backup: ${basename(backupPath)}`,
				"info",
		);
	} catch (error) {
		ctx.ui.notify(
			`Deleted ${countLabel(plan.deleteCount)} from the session file, but restoring the exact position failed: ${errorMessage(error)}. The session is loaded at the last remaining entry.`,
			"warning",
		);
	}
}

function countLabel(count: number): string {
	return `${count} ${count === 1 ? "entry" : "entries"}`;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
