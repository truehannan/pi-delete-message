import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Build a session header line. */
export function headerLine(cwd = "/tmp/pi-delete-message-test"): string {
	return JSON.stringify({
		type: "session",
		version: 3,
		id: "test-session-id",
		timestamp: "2025-01-01T00:00:00.000Z",
		cwd,
	});
}

/** Build a generic tree entry line. */
export function entryLine(
	type: string,
	id: string,
	parentId: string | null,
	extra: Record<string, unknown> = {},
): string {
	return JSON.stringify({ type, id, parentId, timestamp: "2025-01-01T00:00:00.000Z", ...extra });
}

/** Build a message entry line. */
export function messageLine(id: string, parentId: string | null, role: string, content: unknown): string {
	return entryLine("message", id, parentId, { message: { role, content, timestamp: 1735689600000 } });
}

export const userLine = (id: string, parentId: string | null, text: string) =>
	messageLine(id, parentId, "user", text);

export const assistantLine = (id: string, parentId: string | null, text: string) =>
	messageLine(id, parentId, "assistant", [{ type: "text", text }]);

export const toolResultLine = (id: string, parentId: string | null) =>
	messageLine(id, parentId, "toolResult", [{ type: "text", text: "output" }]);

/** Join lines into file content (header + lines + trailing newline). */
export function sessionContent(lines: string[], withHeader = true): string {
	const all = withHeader ? [headerLine(), ...lines] : lines;
	return all.join("\n") + "\n";
}

/** Create a fresh temp directory (caller must cleanup()). */
export function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-delete-message-test-"));
}

export function cleanup(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
}
