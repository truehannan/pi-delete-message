/**
 * Core session-file surgery for the pi-delete-message extension.
 *
 * Pure, dependency-free logic: parse a session JSONL file, plan the deletion of
 * a message entry and its whole subtree ("everything after it"), and rewrite
 * the file atomically after taking a backup.
 *
 * The pi session format is a tree of entries linked by `id`/`parentId`
 * (https://github.com/earendil-works/pi — see docs/session-format.md). Entries
 * are stored in append order and parents always precede children in the file.
 * The active "leaf" is the current position; deleting an entry therefore means
 * deleting it and every descendant, otherwise children would point at a missing
 * parent.
 */

import { copyFileSync, existsSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** A parsed, tree-participating session entry (anything with an `id`). */
export type TreeEntry = {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
	[key: string]: unknown;
};

export interface RawSessionLine {
	/** The exact original line, without trailing newline. */
	raw: string;
	/** Parsed entry when the line is a JSON object with an id; null otherwise (kept verbatim). */
	entry: TreeEntry | null;
}

export interface ParsedSession {
	/** Raw first line when it is the session header; otherwise null. */
	header: string | null;
	/** All subsequent lines in file order, including unparseable ones. */
	lines: RawSessionLine[];
}

export interface DeletionPlan {
	/** The entry the user picked. */
	targetId: string;
	/** The target plus every transitive descendant — all removed from the file. */
	deletedIds: Set<string>;
	/** How many entries (not raw lines) are deleted. */
	deleteCount: number;
	/** Surviving raw lines in file order, header first when present. */
	keptLines: string[];
	/** Ids still present after the rewrite. */
	keptIds: Set<string>;
	/**
	 * The leaf pi will load after reopening the rewritten file:
	 * SessionManager._buildIndex sets the leaf to the last entry in file order.
	 */
	loadedLeafId: string | null;
	/**
	 * The leaf the session should end up on: the parent of the deleted target
	 * when the current leaf is inside the deleted subtree, otherwise the
	 * current leaf. Null means "before any entry".
	 */
	newLeafId: string | null;
	/** The parent of the deleted target (where the conversation continues). */
	targetParentId: string | null;
}

export class DeletionError extends Error {}

/** Parse a session JSONL string into header and lines. */
export function parseSession(content: string): ParsedSession {
	const rawLines = content.split("\n");
	if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
		rawLines.pop(); // trailing newline
	}
	if (rawLines.length === 0) {
		return { header: null, lines: [] };
	}

	let header: string | null = null;
	const lines: RawSessionLine[] = [];

	rawLines.forEach((raw, index) => {
		if (index === 0) {
			const first = parseLine(raw);
			if (first && first.type === "session") {
				header = raw;
				return;
			}
		}
		const entry = parseLine(raw);
		lines.push({ raw, entry: entry && entry.type !== "session" ? entry : null });
	});

	return { header, lines };
}

function parseLine(raw: string): TreeEntry | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	try {
		const value: unknown = JSON.parse(trimmed);
		if (typeof value !== "object" || value === null) return null;
		const candidate = value as Record<string, unknown>;
		if (typeof candidate.id !== "string" || candidate.id === "") return null;
		return candidate as unknown as TreeEntry;
	} catch {
		return null;
	}
}

/**
 * Plan the deletion of `targetId` and its subtree.
 * @param content raw session file content
 * @param targetId id of the entry to delete
 * @param currentLeafId the session's current leaf id (used to compute the new leaf)
 */
export function planDeletion(content: string, targetId: string, currentLeafId: string | null): DeletionPlan {
	const { header, lines } = parseSession(content);

	const entries: TreeEntry[] = [];
	for (const line of lines) if (line.entry) entries.push(line.entry);

	const byId = new Map<string, TreeEntry>();
	for (const entry of entries) byId.set(entry.id, entry);

	const target = byId.get(targetId);
	if (!target) {
		throw new DeletionError(`Entry "${targetId}" not found in the session file.`);
	}

	// Collect the target and all transitive descendants via a children index.
	const children = new Map<string, TreeEntry[]>();
	for (const entry of entries) {
		const parentId = entry.parentId ?? null;
		if (parentId === null) continue;
		const list = children.get(parentId);
		if (list) list.push(entry);
		else children.set(parentId, [entry]);
	}

	const deletedIds = new Set<string>();
	const queue: TreeEntry[] = [target];
	while (queue.length > 0) {
		const entry = queue.pop()!;
		if (deletedIds.has(entry.id)) continue;
		deletedIds.add(entry.id);
		for (const child of children.get(entry.id) ?? []) queue.push(child);
	}

	// Surviving lines, in original file order, preserving unparseable lines.
	const keptLines: string[] = [];
	const keptIds = new Set<string>();
	const keptEntries: TreeEntry[] = [];
	if (header !== null) keptLines.push(header);
	for (const line of lines) {
		if (line.entry && deletedIds.has(line.entry.id)) continue;
		if (line.entry) {
			keptIds.add(line.entry.id);
			keptEntries.push(line.entry);
		}
		keptLines.push(line.raw);
	}

	// Integrity check: the rewrite must not create new orphans. A survivor's
	// parent must either survive, be the root (null), or already have been
	// dangling before the edit (pre-existing damage we keep verbatim).
	for (const entry of keptEntries) {
		const parentId = entry.parentId ?? null;
		if (parentId === null) continue;
		if (keptIds.has(parentId)) continue;
		if (!byId.has(parentId)) continue; // pre-existing orphan
		throw new DeletionError(
			`Internal error: rewrite would orphan entry "${entry.id}" (parent "${parentId}" is deleted).`,
		);
	}

	// Leaf after reopening: SessionManager sets the leaf to the last entry in file order.
	const loadedLeafId = keptEntries.length > 0 ? keptEntries[keptEntries.length - 1].id : null;

	// Desired leaf after the deletion.
	const targetParentId = target.parentId ?? null;
	let newLeafId: string | null;
	if (currentLeafId === null) {
		// Session sits "before any entry" (e.g. first message restored in the editor): stay there.
		newLeafId = null;
	} else if (byId.has(currentLeafId)) {
		// Current leaf is inside the deleted subtree -> continue from the target's parent.
		// Otherwise keep the current position.
		newLeafId = deletedIds.has(currentLeafId) ? targetParentId : currentLeafId;
	} else {
		// Leaf unknown on disk (defensive; should not happen for persisted sessions):
		// accept whatever position reloading lands on.
		newLeafId = loadedLeafId;
	}

	return {
		targetId,
		deletedIds,
		deleteCount: deletedIds.size,
		keptLines,
		keptIds,
		loadedLeafId,
		newLeafId,
		targetParentId,
	};
}

export interface ApplyResult {
	/** Path of the backup copy written before the rewrite. */
	backupPath: string;
	/** Number of entries deleted. */
	deletedCount: number;
}

/**
 * Apply a deletion plan to a session file on disk.
 * Writes a timestamped backup first, then rewrites the file atomically
 * (temp file + rename). Unparseable lines are preserved verbatim.
 */
export function applyDeletion(sessionFile: string, plan: DeletionPlan): ApplyResult {
	if (!existsSync(sessionFile)) {
		throw new DeletionError(`Session file does not exist: ${sessionFile}`);
	}

	const backupPath = reserveBackupPath(sessionFile);
	copyFileSync(sessionFile, backupPath);

	const tmpPath = join(dirname(sessionFile), `.${basename(sessionFile)}.tmp-${process.pid}`);
	const payload = plan.keptLines.length > 0 ? plan.keptLines.join("\n") + "\n" : "";
	try {
		writeFileSync(tmpPath, payload, { encoding: "utf8" });
		renameSync(tmpPath, sessionFile);
	} catch (error) {
		try {
			if (existsSync(tmpPath)) unlinkSync(tmpPath);
		} catch {
			/* best effort */
		}
		// Restore the original from the backup so the file is left untouched.
		try {
			copyFileSync(backupPath, sessionFile);
		} catch {
			/* best effort */
		}
		throw error;
	}

	return { backupPath, deletedCount: plan.deleteCount };
}

/** Pick `<session>.<timestamp>.bak`, appending -2, -3… on collisions. */
function reserveBackupPath(sessionFile: string): string {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	let candidate = `${sessionFile}.${stamp}.bak`;
	let counter = 2;
	while (existsSync(candidate)) {
		candidate = `${sessionFile}.${stamp}-${counter}.bak`;
		counter++;
	}
	return candidate;
}

// ---------------------------------------------------------------------------
// Entry display helpers (picker labels, previews).
// ---------------------------------------------------------------------------

interface ContentBlock {
	type: string;
	[key: string]: unknown;
}

/** Short, single-line preview of a message-like entry's content. */
export function entryPreview(entry: TreeEntry): string {
	let content: unknown = null;
	if (entry.type === "message" && typeof entry.message === "object" && entry.message !== null) {
		content = (entry.message as Record<string, unknown>).content;
	} else if (entry.type === "custom_message") {
		content = entry.content;
	} else if (entry.type === "compaction") {
		content = entry.summary;
	} else if (entry.type === "branch_summary") {
		content = entry.summary;
	}
	return previewContent(content) || `[${entry.type}]`;
}

function previewContent(content: unknown): string {
	if (typeof content === "string") return content.replace(/\s+/g, " ").trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content as ContentBlock[]) {
		if (typeof block !== "object" || block === null) continue;
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		} else if (block.type === "toolCall") {
			const name = typeof block.name === "string" ? block.name : "tool";
			parts.push(`[tool call: ${name}]`);
		} else if (block.type === "image") {
			parts.push("[image]");
		}
	}
	return parts.join(" ").trim();
}

/** Human label for an entry's role, e.g. "user", "assistant", "custom". */
export function entryRoleLabel(entry: TreeEntry): string {
	if (entry.type === "message" && typeof entry.message === "object" && entry.message !== null) {
		const role = (entry.message as Record<string, unknown>).role;
		return typeof role === "string" ? role : "message";
	}
	if (entry.type === "custom_message") return "custom";
	return entry.type;
}

/** True for entries offered as deletion targets: visible conversation messages. */
export function isDeletableMessage(entry: TreeEntry): boolean {
	if (entry.type === "custom_message") return true;
	if (entry.type !== "message") return false;
	const message = entry.message as Record<string, unknown> | undefined;
	const role = message && typeof message === "object" ? message.role : undefined;
	// user / assistant conversation messages only: system messages carry prompt
	// state and tool results must stay paired with their tool calls.
	return role === "user" || role === "assistant";
}

/** One-line picker label for an entry. */
export function describeEntry(entry: TreeEntry, index: number, onCurrentBranch: boolean): string {
	const branch = onCurrentBranch ? "" : " [other branch]";
	const preview = singleLine(entryPreview(entry), 64);
	const role = entryRoleLabel(entry);
	return `#${index} [${role}]${branch} ${preview} (${entry.id})`;
}

/** Collapse whitespace and truncate to `max` characters (ellipsis marker). */
export function singleLine(text: string, max: number): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= max) return collapsed;
	return collapsed.slice(0, max - 1) + "…";
}
