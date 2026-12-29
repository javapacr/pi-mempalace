/**
 * MempalaceCli — infrastructure wrapper around the `mempalace` CLI binary.
 *
 * Handles binary resolution, argument construction, synchronous execution,
 * and fire-and-forget background spawning.
 */

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { MempalaceConfig } from "../domain/types";
import { resolveMempalaceConfig } from "../domain/palace-router";
import {
	LOG_MAX_BYTES,
	ensureStateDir,
	ledgerPath,
	logPath,
} from "./mine-journal";

const execFileAsync = promisify(execFile);

/** Module-level cache — resolved once per process. */
let _bin: string | null = null;

/** One transcript to mine in the background; `mtimeMs` is its ledger key. */
export interface MineJob {
	readonly file: string;
	readonly palace: string;
	readonly mtimeMs: number | null;
}

/**
 * Child-side wrapper: it outlives pi, so only it can record the exit status.
 * A constant script — every value arrives as a positional argument and is
 * only ever expanded inside quotes, so no path is evaluated by the shell.
 * Args: log ledger maxBytes bin, then (palace, mtime, file) per job.
 */
const MINE_SCRIPT = `
umask 077
log=$1 ledger=$2 max=$3 bin=$4
shift 4
out="$log.$$.out"
while [ $# -ge 3 ]; do
	palace=$1 mtime=$2 file=$3
	shift 3
	if [ -f "$log" ] && [ "$(wc -c < "$log")" -gt "$max" ]; then mv -f "$log" "$log.1"; fi
	printf '%s mine start palace=%s file=%s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$palace" "$file" >> "$log"
	"$bin" --palace "$palace" mine "$file" --mode convos --wing sessions > "$out" 2>&1 < /dev/null
	status=$?
	{
		tail -c 4096 "$out"
		printf '%s mine exit=%s file=%s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$status" "$file"
	} >> "$log"
	rm -f "$out"
	if [ "$status" -eq 0 ] && [ -n "$mtime" ]; then
		printf '%s\\t%s\\n' "$mtime" "$file" >> "$ledger"
	fi
done
`;

export class MempalaceCli {
	/** Resolve the mempalace binary path (cached after first call). */
	async getBin(): Promise<string> {
		if (_bin) return _bin;
		try {
			const { stdout } = await execFileAsync("which", ["mempalace"], {
				timeout: 3000,
			});
			_bin = stdout.trim();
		} catch {
			_bin = "mempalace"; // fall back to PATH lookup at spawn time
		}
		return _bin;
	}

	/**
	 * Build CLI args, always inserting `--palace <path>` so the CLI binary's
	 * hardcoded default (~/.mempalace/palace) is never relied upon.
	 */
	buildArgs(config: MempalaceConfig, opArgs: string[]): string[] {
		return ["--palace", config.palace].concat(opArgs);
	}

	/** Run mempalace CLI synchronously (awaited). Throws on non-zero exit. */
	async run(args: string[], config?: MempalaceConfig, timeoutMs = 15000): Promise<string> {
		const bin = await this.getBin();
		const effectiveConfig =
			config ?? (await resolveMempalaceConfig(process.cwd()));
		const cliArgs = this.buildArgs(effectiveConfig, args);
		const { stdout } = await execFileAsync(bin, cliArgs, { timeout: timeoutMs });
		return stdout;
	}

	/**
	 * Mine the jobs sequentially in one detached background process —
	 * fire-and-forget, logged and ledgered by the child itself.
	 *
	 * Uses the cached bin path (warmed at session_start via getBin()).
	 * The spawn happens synchronously in the call stack so no pending
	 * promise or async I/O handle lingers to block event-loop drain.
	 */
	spawnMines(jobs: readonly MineJob[]): void {
		if (jobs.length === 0) return;
		try {
			ensureStateDir();
			const child = spawn(
				"/bin/sh",
				[
					"-c",
					MINE_SCRIPT,
					"mempalace-mine",
					logPath(),
					ledgerPath("mined"),
					String(LOG_MAX_BYTES),
					_bin ?? "mempalace",
					...jobs.flatMap((j) => [j.palace, String(j.mtimeMs ?? ""), j.file]),
				],
				{ detached: true, stdio: "ignore" },
			);
			child.on("error", () => {}); // suppress unhandled spawn errors
			child.unref();
		} catch {
			// best-effort
		}
	}
}
