/**
 * Mine journal and startup catch-up. Everything runs in temp dirs; the CLI is
 * a fake, except that the real /bin/sh wrapper is run against a stub
 * `mempalace` script to pin argv, logging, exit status and the ledger.
 */

import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	CATCH_UP_LIMIT,
	MiningUseCase,
} from "../application/mining.usecase";
import { CVP_PALACE, CVP_ROOT, SessionState } from "../domain/types";
import { registerMempalaceEvents } from "../infrastructure/event-registration";
import { MempalaceCli, type MineJob } from "../infrastructure/mempalace-cli";
import {
	LOG_MAX_BYTES,
	appendLog,
	ledgerPath,
	logPath,
	mtimeOf,
	record,
} from "../infrastructure/mine-journal";

const ENV_KEYS = [
	"MEMPALACE_PALACE",
	"PI_CODING_AGENT_DIR",
	"PI_CODING_AGENT_SESSION_DIR",
	"PI_MEMPALACE_STATE_DIR",
	"PI_SUBAGENT_CHILD",
	"PI_MEMPALACE_CHILD_WAKEUP",
	"PATH",
] as const;

let scratch = "";
let savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
	scratch = await mkdtemp(join(tmpdir(), "mine-catch-up-"));
	savedEnv = {};
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	delete process.env.PI_CODING_AGENT_SESSION_DIR;
	process.env.MEMPALACE_PALACE = join(scratch, "palace");
	process.env.PI_CODING_AGENT_DIR = join(scratch, "agent");
	process.env.PI_MEMPALACE_STATE_DIR = join(scratch, "state");
});

afterEach(async () => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	await rm(scratch, { recursive: true, force: true });
});

const DAY_MS = 24 * 60 * 60 * 1000;

/** A session log under the profile's sessions root, `ageMs` old. */
async function session(
	name: string,
	{ cwd = scratch, ageMs = 60_000, minable = true } = {},
): Promise<string> {
	const file = join(scratch, "agent", "sessions", name);
	const message = (role: string) => ({
		type: "message",
		message: { role, content: "text" },
	});
	const lines = [
		{ type: "session", version: 3, id: "x", cwd },
		message("user"),
		...(minable ? [message("assistant")] : []),
	];
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	const when = new Date(Date.now() - ageMs);
	await utimes(file, when, when);
	return file;
}

function fakeCli() {
	const batches: MineJob[][] = [];
	const cli = {
		getBin: async () => "mempalace",
		spawnMines: (jobs: MineJob[]) => {
			batches.push([...jobs]);
		},
	} as unknown as MempalaceCli;
	return { mining: new MiningUseCase(cli), batches };
}

const read = (path: string) => readFile(path, "utf8").catch(() => "");

describe("catchUp selection", () => {
	it("takes recent unsaved minable logs, subagent runs included, in one batch", async () => {
		const top = await session("--w--/a.jsonl", { ageMs: 1000 });
		const child = await session("--w--/a/run1/run-0/session.jsonl", { ageMs: 2000 });
		const current = await session("--w--/current.jsonl");
		await session("--w--/old.jsonl", { ageMs: 8 * DAY_MS });
		const short = await session("--w--/short.jsonl", { minable: false });
		const saved = await session("--w--/saved.jsonl");
		record("mined", saved, mtimeOf(saved)!);
		const changed = await session("--w--/changed.jsonl", { ageMs: 3000 });
		record("mined", changed, mtimeOf(changed)! - 5000);

		const { mining, batches } = fakeCli();
		await mining.catchUp(current);

		assert.equal(batches.length, 1);
		assert.deepEqual(
			batches[0].map((j) => j.file),
			[top, child, changed],
		);
		assert.ok((await read(logPath())).includes(`mine skipped (not a minable transcript) file=${short}`));

		await mining.catchUp(current);
		assert.equal(
			(await read(logPath())).split(short).length - 1,
			1,
			"an unchanged unminable file is logged once",
		);
	});

	it("bounds the batch", async () => {
		for (let i = 0; i < CATCH_UP_LIMIT + 3; i++) {
			await session(`--w--/${i}.jsonl`, { ageMs: (i + 1) * 1000 });
		}
		const { mining, batches } = fakeCli();
		await mining.catchUp(null);
		assert.equal(batches[0].length, CATCH_UP_LIMIT);
	});

	it("resolves each palace from the log's header cwd, not the current cwd", async () => {
		const project = join(scratch, "project");
		await mkdir(project, { recursive: true });
		await writeFile(join(project, "mempalace.yaml"), "palace_path: /tmp/project-palace\n");
		const work = await session("--a--/work.jsonl", {
			cwd: join(CVP_ROOT, "no-such-repo"),
			ageMs: 1000,
		});
		const yaml = await session("--b--/yaml.jsonl", { cwd: project, ageMs: 2000 });
		const personal = await session("--c--/home.jsonl", { cwd: homedir() + "/nowhere", ageMs: 3000 });

		const { mining, batches } = fakeCli();
		await mining.catchUp(null);

		assert.deepEqual(
			batches[0].map((j) => [j.file, j.palace]),
			[
				[work, CVP_PALACE],
				[yaml, "/tmp/project-palace"],
				[personal, join(scratch, "palace")],
			],
		);
	});

	it("spawns nothing when there is nothing to do", async () => {
		const { mining, batches } = fakeCli();
		await mining.catchUp(null);
		assert.deepEqual(batches, []);
	});
});

/** A stub `mempalace` first on PATH: records argv, fails for names with "bad". */
async function stubCli(): Promise<void> {
	const bin = join(scratch, "bin");
	await mkdir(bin, { recursive: true });
	await writeFile(
		join(bin, "mempalace"),
		`#!/bin/sh
printf '%s|' "$@" >> "${join(scratch, "argv")}"
echo >> "${join(scratch, "argv")}"
case "$4" in *bad*) echo "database is down" >&2; exit 1;; esac
echo "filed ok"
`,
	);
	await chmod(join(bin, "mempalace"), 0o755);
	process.env.PATH = `${bin}:${process.env.PATH}`;
}

async function until(check: () => Promise<boolean>): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.fail("timed out waiting for the background mine");
}

describe("background wrapper (real /bin/sh, stub CLI)", () => {
	it("mines in order, logs output and exit status, ledgers only successes, evaluates no path", async () => {
		await stubCli();
		const marker = join(scratch, "injected");
		const bad = join(scratch, "bad.jsonl");
		const evil = join(scratch, `a $(touch injected) \`touch injected\`; '" b.jsonl`);
		new MempalaceCli().spawnMines([
			{ file: bad, palace: "/p one", mtimeMs: 11 },
			{ file: evil, palace: "/p; touch " + marker, mtimeMs: 22 },
		]);
		await until(async () => (await read(ledgerPath("mined"))) !== "");

		assert.equal(await read(ledgerPath("mined")), `22\t${evil}\n`);
		assert.equal(
			await read(join(scratch, "argv")),
			`--palace|/p one|mine|${bad}|--mode|convos|--wing|sessions|\n` +
				`--palace|/p; touch ${marker}|mine|${evil}|--mode|convos|--wing|sessions|\n`,
		);
		const log = await read(logPath());
		assert.match(log, /database is down/);
		assert.ok(log.includes(`mine exit=1 file=${bad}`));
		assert.ok(log.includes("filed ok"));
		assert.ok(log.includes(`mine exit=0 file=${evil}`));
		assert.equal(existsSync(marker), false);
		assert.equal(existsSync("injected"), false);
	});

	it("the log is rotated past the cap", async () => {
		appendLog("x".repeat(LOG_MAX_BYTES));
		appendLog("next");
		assert.ok((await stat(logPath())).size < 100);
		assert.ok(existsSync(`${logPath()}.1`));
	});
});

describe("compaction mine journal", () => {
	it("logs output and status; ledgers only success", async () => {
		const file = await session("--w--/a.jsonl");
		let fail = true;
		const mining = new MiningUseCase({
			run: async () => {
				if (fail) throw Object.assign(new Error("boom"), { code: 1, stderr: "database is down" });
				return "filed ok";
			},
		} as unknown as MempalaceCli);

		await mining.mineSync(file, scratch);
		assert.match(await read(logPath()), /database is down\nmine exit=1 /);
		assert.equal(await read(ledgerPath("mined")), "");

		fail = false;
		await mining.mineSync(file, scratch);
		assert.match(await read(logPath()), /filed ok\nmine exit=0 /);
		assert.equal(await read(ledgerPath("mined")), `${mtimeOf(file)}\t${file}\n`);
	});
});

describe("session_start catch-up gate", () => {
	async function launches(reason: string, mode: string): Promise<number> {
		let calls = 0;
		let handler: ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
		const pi = {
			on: (name: string, fn: typeof handler) => {
				if (name === "session_start") handler = fn;
			},
			events: { on: () => {} },
			registerCommand: () => {},
		} as unknown as ExtensionAPI;
		const stub = <T>(value: unknown) => value as T;
		registerMempalaceEvents(
			pi,
			new SessionState(),
			stub({ execute: async () => null }),
			stub({}),
			stub({}),
			stub({
				catchUp: async () => {
					calls++;
				},
			}),
			stub({}),
		);
		await handler!(
			{ reason },
			{ mode, cwd: scratch, sessionManager: { getSessionFile: () => null }, ui: { notify: () => {} } },
		);
		return calls;
	}

	it("runs only for a primary interactive launch", async () => {
		delete process.env.PI_SUBAGENT_CHILD;
		delete process.env.PI_MEMPALACE_CHILD_WAKEUP;
		assert.equal(await launches("startup", "tui"), 1);
		for (const reason of ["reload", "new", "resume", "fork"]) {
			assert.equal(await launches(reason, "tui"), 0, reason);
		}
		for (const mode of ["print", "json", "rpc"]) {
			assert.equal(await launches("startup", mode), 0, mode);
		}
		process.env.PI_SUBAGENT_CHILD = "1";
		assert.equal(await launches("startup", "tui"), 0, "child");
		process.env.PI_MEMPALACE_CHILD_WAKEUP = "1";
		assert.equal(await launches("startup", "tui"), 0, "hatched child");
	});
});
