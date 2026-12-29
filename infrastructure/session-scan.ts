/**
 * Session-log discovery for the startup catch-up: every *.jsonl under the
 * profile's sessions root (subagent run-N/session.jsonl included), and the
 * cwd recorded in a log's session header.
 */

import { closeSync, openSync, readSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { profileAgentDir } from "./settings-reader";

export interface SessionLog {
	readonly file: string;
	readonly mtimeMs: number;
}

export function sessionsRoot(): string {
	return (
		process.env.PI_CODING_AGENT_SESSION_DIR || join(profileAgentDir(), "sessions")
	);
}

/** Logs modified at or after `cutoffMs`, newest first. Never throws. */
export async function findSessionLogs(
	root: string,
	cutoffMs: number,
): Promise<SessionLog[]> {
	const logs: SessionLog[] = [];
	try {
		const entries = await readdir(root, { recursive: true, withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
			// `path` is the pre-20.12 name of `parentPath`.
			const file = join(entry.parentPath ?? entry.path, entry.name);
			try {
				const mtimeMs = Math.floor((await stat(file)).mtimeMs);
				if (mtimeMs >= cutoffMs) logs.push({ file, mtimeMs });
			} catch {
				// vanished between listing and stat
			}
		}
	} catch {
		// no sessions root yet
	}
	return logs.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** The `cwd` of the session header (first line), or null. Bounded read. */
export function readSessionCwd(file: string): string | null {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const buf = Buffer.alloc(16 * 1024);
		const n = readSync(fd, buf, 0, buf.length, 0);
		const first = buf.toString("utf8", 0, n).split("\n", 1)[0];
		const header = JSON.parse(first) as { type?: unknown; cwd?: unknown };
		return header.type === "session" && typeof header.cwd === "string" && header.cwd
			? header.cwd
			: null;
	} catch {
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
