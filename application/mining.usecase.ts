/**
 * MiningUseCase — mines session transcripts into MemPalace.
 *
 * File-granular: each call mines ONE session transcript file (the CLI
 * positional accepts a directory or, with --mode convos, a single
 * conversation file). Every session mines its own transcript; subagent
 * children mine theirs at their own shutdown.
 *
 * Three modes:
 *  - mineSync:       awaited, used before compaction so verbatim text is
 *                    preserved before the session is summarised.
 *  - mineBackground: fire-and-forget, used on session shutdown.
 *  - catchUp:        background retry of unsaved recent logs at startup.
 *
 * Every mine and skip is journalled (infrastructure/mine-journal.ts).
 */

import type { MempalaceCli, MineJob } from "../infrastructure/mempalace-cli";
import {
	appendLog,
	loadLedger,
	mtimeOf,
	record,
} from "../infrastructure/mine-journal";
import {
	findSessionLogs,
	readSessionCwd,
	sessionsRoot,
} from "../infrastructure/session-scan";
import { isMinableTranscript } from "../infrastructure/transcript-probe";
import { resolveMempalaceConfig } from "../domain/palace-router";
import type { MempalaceConfig } from "../domain/types";

export const CATCH_UP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const CATCH_UP_LIMIT = 5;

/**
 * All modes first ask `isMinable` whether MemPalace would parse the file as
 * a pi conversation. A transcript it would ingest as raw JSON (fewer than two
 * text messages) is skipped: that fallback chunks pi's system prompt and tool
 * JSON schemas into drawers (domain/pi-transcript.ts, docs/backlog/012).
 */
export class MiningUseCase {
	constructor(
		private readonly cli: MempalaceCli,
		private readonly isMinable: (sessionFile: string) => boolean = isMinableTranscript,
	) {}

	/** Synchronous mine — awaits completion. Non-fatal on failure. */
	async mineSync(sessionFile: string, cwd: string): Promise<void> {
		if (!this.isMinable(sessionFile)) return logSkip(sessionFile);
		const config = await resolveMempalaceConfig(cwd);
		const mtimeMs = mtimeOf(sessionFile);
		appendLog(`mine start (compaction) palace=${config.palace} file=${sessionFile}`);
		try {
			const out = await this.cli.run(
				["mine", sessionFile, "--mode", "convos", "--wing", "sessions"],
				config,
			);
			appendLog(`${tail(out)}\nmine exit=0 file=${sessionFile}`);
			if (mtimeMs !== null) record("mined", sessionFile, mtimeMs);
		} catch (error) {
			// Non-fatal: don't block compaction because mining failed.
			const e = error as {
				code?: unknown;
				signal?: unknown;
				stdout?: string;
				stderr?: string;
				message?: string;
			};
			const output = `${e.stdout ?? ""}${e.stderr ?? ""}` || (e.message ?? String(error));
			appendLog(
				`${tail(output)}\nmine exit=${e.code ?? e.signal ?? "error"} file=${sessionFile}`,
			);
		}
	}

	/**
	 * Background mine — fire-and-forget. Used on quit and on session-replacement
	 * teardowns (new/resume/fork); reload is skipped (same session continues).
	 *
	 * Takes a pre-resolved config so the shutdown path is fully
	 * synchronous: no config reads, no promises, no lingering handles. The
	 * minability probe is a bounded synchronous read of the transcript head.
	 */
	mineBackground(sessionFile: string, config: MempalaceConfig): void {
		if (!this.isMinable(sessionFile)) return logSkip(sessionFile);
		this.cli.spawnMines([
			{ file: sessionFile, palace: config.palace, mtimeMs: mtimeOf(sessionFile) },
		]);
	}

	/**
	 * Startup catch-up: retry recent logs that never got saved (crash, kill,
	 * database down). Takes up to CATCH_UP_LIMIT of the newest unledgered,
	 * minable logs and mines them in one background process. Each palace comes
	 * from the cwd in that log's header, never the current cwd: work and
	 * personal palaces differ.
	 */
	async catchUp(currentSessionFile: string | null, now = Date.now()): Promise<void> {
		const cutoff = now - CATCH_UP_WINDOW_MS;
		const logs = await findSessionLogs(sessionsRoot(), cutoff);
		const mined = loadLedger("mined", cutoff);
		const skipped = loadLedger("skipped", cutoff);
		const jobs: MineJob[] = [];
		for (const { file, mtimeMs } of logs) {
			if (jobs.length >= CATCH_UP_LIMIT) break;
			if (file === currentSessionFile) continue;
			if (mined.get(file) === mtimeMs || skipped.get(file) === mtimeMs) continue;
			const cwd = this.isMinable(file) ? readSessionCwd(file) : null;
			if (cwd === null) {
				logSkip(file);
				record("skipped", file, mtimeMs);
				continue;
			}
			const { palace } = await resolveMempalaceConfig(cwd);
			jobs.push({ file, palace, mtimeMs });
		}
		if (jobs.length === 0) return;
		await this.cli.getBin();
		this.cli.spawnMines(jobs);
	}
}

function logSkip(file: string): void {
	appendLog(`mine skipped (not a minable transcript) file=${file}`);
}

/** Last part of the CLI output, enough to show why a mine failed. */
function tail(output: string): string {
	return output.slice(-4096).trimEnd();
}
