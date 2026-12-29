/**
 * Mine journal — the on-disk record of transcript mining, outside any repo:
 *  - mine.log     what was mined, its output and exit status, and skips
 *                 (rotated once past LOG_MAX_BYTES, so at most ~2x on disk)
 *  - mined.tsv    ledger of successful mines, `<mtime ms>\t<path>` per line
 *  - skipped.tsv  same format, so catch-up logs each unminable file once
 *
 * State dir: $PI_MEMPALACE_STATE_DIR, else ~/.mempalace/pi-extension.
 * Everything is best-effort and synchronous: journalling must never break a
 * mine or delay shutdown.
 */

import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const LOG_MAX_BYTES = 512 * 1024;

export type LedgerName = "mined" | "skipped";

export function stateDir(): string {
	return (
		process.env.PI_MEMPALACE_STATE_DIR ||
		join(homedir(), ".mempalace", "pi-extension")
	);
}

export const logPath = (): string => join(stateDir(), "mine.log");
export const ledgerPath = (name: LedgerName): string =>
	join(stateDir(), `${name}.tsv`);

export function ensureStateDir(): void {
	try {
		mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
	} catch {
		// best-effort
	}
}

/** Modification time in whole ms (the ledger key), or null when unstatable. */
export function mtimeOf(file: string): number | null {
	try {
		return Math.floor(statSync(file).mtimeMs);
	} catch {
		return null;
	}
}

export function appendLog(text: string): void {
	try {
		ensureStateDir();
		const path = logPath();
		try {
			if (statSync(path).size > LOG_MAX_BYTES) renameSync(path, `${path}.1`);
		} catch {
			// no log yet
		}
		appendFileSync(path, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 });
	} catch {
		// best-effort
	}
}

export function record(name: LedgerName, file: string, mtimeMs: number): void {
	if (/[\t\n]/.test(file)) return;
	try {
		ensureStateDir();
		appendFileSync(ledgerPath(name), `${mtimeMs}\t${file}\n`, { mode: 0o600 });
	} catch {
		// best-effort
	}
}

/**
 * Read a ledger as path → latest recorded mtime, dropping entries older than
 * `cutoffMs` and rewriting the file when that shrinks it. An append racing
 * the rewrite can be lost, which only costs one redundant mine.
 */
export function loadLedger(name: LedgerName, cutoffMs: number): Map<string, number> {
	const entries = new Map<string, number>();
	try {
		const path = ledgerPath(name);
		const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
		for (const line of lines) {
			const tab = line.indexOf("\t");
			const mtime = Number(line.slice(0, tab));
			if (tab > 0 && mtime >= cutoffMs) entries.set(line.slice(tab + 1), mtime);
		}
		if (entries.size < lines.length) {
			const tmp = `${path}.${process.pid}.tmp`;
			writeFileSync(
				tmp,
				[...entries].map(([file, mtime]) => `${mtime}\t${file}\n`).join(""),
				{ mode: 0o600 },
			);
			renameSync(tmp, path);
		}
	} catch {
		// no ledger yet
	}
	return entries;
}
