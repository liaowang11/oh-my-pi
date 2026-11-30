import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import {
	GC_AUTO_COMPRESS_INTERVAL_MS,
	GC_AUTO_COMPRESS_LOG,
	scheduleGcAutoCompress,
} from "@oh-my-pi/pi-coding-agent/cli/gc-auto-compress";
import { type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import * as gcCompress from "@oh-my-pi/pi-coding-agent/cli/gc-compress";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as mailbox from "@oh-my-pi/pi-coding-agent/messaging/mailbox";
import * as transport from "@oh-my-pi/pi-coding-agent/messaging/transport";
import { getAgentDir, getHistoryDbPath, getSessionsDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

let root: string;
let writes: string[] = [];
let stderrWrites: string[] = [];
let stdoutSpy: { mockRestore(): void } | undefined;
let stderrSpy: { mockRestore(): void } | undefined;
let settingsState: SettingsTestState | undefined;
const originalExitCode = process.exitCode;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-"));
	spyOn(transport, "messagingRegistryDir").mockReturnValue(path.join(root, "messaging"));
	await fs.mkdir(path.join(root, "messaging"), { mode: 0o700 });
	writes = [];
	stderrWrites = [];
	process.exitCode = 0;
	stdoutSpy = spyOn(process.stdout, "write").mockImplementation(chunk => {
		writes.push(String(chunk));
		return true;
	});
	stderrSpy = spyOn(process.stderr, "write").mockImplementation(chunk => {
		stderrWrites.push(String(chunk));
		return true;
	});
});

afterEach(async () => {
	stdoutSpy?.mockRestore();
	stdoutSpy = undefined;
	stderrSpy?.mockRestore();
	stderrSpy = undefined;
	vi.restoreAllMocks();
	setSystemTime();
	process.exitCode = originalExitCode;
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	// gc and Settings.init open agent.db under root; Windows cannot delete an open file.
	AgentStorage.close();
	await fs.rm(root, { recursive: true, force: true });
});

async function writeSession(
	agentDir: string,
	project: string,
	id: string,
	status: "complete" | "pending" | "interrupted",
	options: { blobRef?: string; ageDays?: number; filename?: string } = {},
): Promise<string> {
	const sessionDir = path.join(getSessionsDir(agentDir), project);
	await fs.mkdir(sessionDir, { recursive: true });
	const file = path.join(sessionDir, `${options.filename ?? id}.jsonl`);
	const lines = [
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" }),
	];
	if (options.blobRef) {
		lines.push(JSON.stringify({ type: "message", message: { role: "user", content: options.blobRef } }));
	}
	if (status === "complete") {
		lines.push(JSON.stringify({ type: "message", message: { role: "assistant", content: [] } }));
	} else if (status === "pending") {
		lines.push(JSON.stringify({ type: "message", message: { role: "user", content: "waiting" } }));
	} else {
		lines.push(
			JSON.stringify({
				type: "message",
				message: { role: "assistant", content: [{ type: "toolCall", id: "tool-1" }] },
			}),
		);
	}
	await Bun.write(file, `${lines.join("\n")}\n`);
	if (options.ageDays !== undefined) {
		const ts = new Date(Date.now() - options.ageDays * 86_400_000);
		await fs.utimes(file, ts, ts);
	}
	return file;
}

async function agePath(file: string, ageDays = 1): Promise<void> {
	const ts = new Date(Date.now() - ageDays * 86_400_000);
	await fs.utimes(file, ts, ts);
}

describe("runGcCommand blob sweep", () => {});

describe("runGcCommand history checkpoint", () => {});

describe("runGcCommand session staging sweep", () => {});

function queueMail(sessionId: string, id: string, body: string) {
	return mailbox.enqueueOffline(sessionId, {
		id,
		from: {
			sessionId: "sender",
			name: "sender",
			shortId: "12345678",
			cwd: root,
			entryId: "sender-entry",
			class: "bypass",
		},
		body,
		chain: [],
		sentAt: Date.now(),
	});
}

describe("runGcCommand cold-session archive", () => {
	test("archives old completed sessions while honoring keep-count and active-status skips", async () => {
		const archiveMe = await writeSession(root, "project", "archive-me", "complete", { ageDays: 90 });
		await queueMail("archive-me", "archive-mail", "retire on archive");
		// 60d keeps keep-recent cold-eligible (>30d cutoff) yet unambiguously newer than
		// archive-me's 90d, so retainNewestGlobal:1 deterministically protects it regardless
		// of readdir order when two sessions would otherwise share an mtime millisecond.
		const keepRecent = await writeSession(root, "project", "keep-recent", "complete", { ageDays: 60 });
		const pending = await writeSession(root, "project", "pending", "pending", { ageDays: 90 });
		const interrupted = await writeSession(root, "project", "interrupted", "interrupted", { ageDays: 90 });
		await fs.mkdir(archiveMe.slice(0, -".jsonl".length), { recursive: true });
		await Bun.write(path.join(archiveMe.slice(0, -".jsonl".length), "0.bash.log"), "artifact");
		const original = await Bun.file(archiveMe).bytes();

		const result = await runGcCommand({
			flags: {
				agentDir: root,
				archive: true,
				coldArchiveAfterDays: 30,
				retainNewestGlobal: 1,
				retainNewestPerCwd: 0,
				apply: true,
			},
		});
		const archived = path.join(root, "archive", "sessions", "project", "archive-me.jsonl.gz");

		expect(result.archive?.archived).toBe(1);
		expect(result.archive?.skippedActive).toBe(2);
		expect(await Bun.file(archiveMe).exists()).toBe(false);
		expect(await mailbox.drainOffline("archive-me")).toEqual([]);
		expect(await Bun.file(archived).exists()).toBe(true);
		expect(new Uint8Array(gunzipSync(await Bun.file(archived).bytes()))).toEqual(original);
		expect(await Bun.file(path.join(archived.slice(0, -".jsonl.gz".length), "0.bash.log")).exists()).toBe(true);
		expect(await Bun.file(keepRecent).exists()).toBe(true);
		expect(await Bun.file(pending).exists()).toBe(true);
		expect(await Bun.file(interrupted).exists()).toBe(true);
	});

	test("restores byte-identical journal bytes when moving artifacts fails after compression", async () => {
		const session = await writeSession(root, "project", "rollback", "complete");
		const header = JSON.stringify({
			type: "session",
			version: 3,
			id: "rollback",
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: "/tmp",
		});
		const message = JSON.stringify({
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "界".repeat(8 * 1024) }] },
		});
		const original = new TextEncoder().encode(`${header}\r\n${message}`);
		await Bun.write(session, original);
		await agePath(session, 90);
		const artifacts = session.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "0.bash.log"), "retained artifact");
		await queueMail("rollback", "rollback-mail", "keep on rollback");
		const archiveDir = path.join(root, "archive", "sessions", "project");
		const rename = fs.rename.bind(fs);
		const renameSpy = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
			if (String(source) === artifacts) throw new Error("artifact move failed");
			await rename(source, destination);
		});
		let result: GcResult;
		try {
			result = await runGcCommand({
				flags: {
					agentDir: root,
					archive: true,
					apply: true,
					coldArchiveAfterDays: 0,
					retainNewestGlobal: 0,
					retainNewestPerCwd: 0,
				},
			});
		} finally {
			renameSpy.mockRestore();
		}

		expect(result.archive?.archived).toBe(0);
		expect(result.archive?.errors).toEqual([`${session}: artifact move failed`]);
		expect(await Bun.file(session).bytes()).toEqual(original);
		expect((await mailbox.drainOffline("rollback")).map(item => item.message.id)).toEqual(["rollback-mail"]);
		expect(await Bun.file(path.join(artifacts, "0.bash.log")).text()).toBe("retained artifact");
		expect(await fs.readdir(archiveDir)).toEqual([]);
		expect((await fs.readdir(path.dirname(session))).sort()).toEqual(["rollback", "rollback.jsonl"]);
	});
});

describe("runGcCommand lock handling", () => {});

describe("runGcCommand stale state", () => {});

// Test roots live under the temp dir, so its filesystem decides which backend tests run. The volume type alone
// does not prove the tool stores files compressed (macOS 27 `ditto --hfsCompression` writes plain copies, #16244),
// so tests that need a file to end up compressed on disk require the same probe `gc --compress --apply` runs.
const method = await gcCompress.compressMethod(os.tmpdir());
const supported = method !== undefined;
const compresses = method !== undefined && (await gcCompress.compressionWorks(os.tmpdir(), method));
const apfsCompresses = compresses && method === "apfs";

describe("runGcCommand session compression", () => {
	const filler =
		`${JSON.stringify({ type: "message", message: { role: "toolResult", content: "line ".repeat(40) } })}\n`.repeat(
			400,
		);

	/** Ages `file` to a timestamp with sub-millisecond digits, which a `Date` cannot carry. */
	async function agePathSubMs(file: string, ageDays: number): Promise<void> {
		const seconds = Math.floor((Date.now() - ageDays * 86_400_000) / 1000) + 0.123456;
		await fs.utimes(file, seconds, seconds);
	}

	/** An idle session with a compressible transcript and one artifact; filler precedes its final turn. */
	async function writeIdleSession(id: string, status: "complete" | "pending" = "complete", ageDays = 30) {
		const file = await writeSession(root, "project", id, status);
		const lines = (await Bun.file(file).text()).split("\n");
		lines.splice(1, 0, filler.trimEnd());
		await Bun.write(file, lines.join("\n"));
		const artifact = path.join(file.slice(0, -".jsonl".length), "1.bash.log");
		await fs.mkdir(path.dirname(artifact), { recursive: true });
		await Bun.write(artifact, filler);
		await agePathSubMs(artifact, ageDays);
		await agePathSubMs(file, ageDays);
		return { file, artifact };
	}

	async function snapshot(file: string) {
		const stat = await fs.stat(file);
		return {
			bytes: await Bun.file(file).text(),
			mtimeNs: (await fs.stat(file, { bigint: true })).mtimeNs,
			allocated: stat.blocks * 512,
			size: stat.size,
		};
	}

	test.skipIf(supported)("reports the phase unsupported without touching sessions", async () => {
		const { file } = await writeIdleSession(Bun.randomUUIDv7());
		const before = await snapshot(file);

		const result = await runGcCommand({ flags: { agentDir: root, compress: true, apply: true } });

		expect(result.compress).toMatchObject({ supported: false, scanned: 0, compressed: 0, errors: [] });
		expect(await snapshot(file)).toEqual(before);
	});

	test.skipIf(!compresses)("--apply stores an idle session compressed with identical bytes and mtimes", async () => {
		const { file, artifact } = await writeIdleSession(Bun.randomUUIDv7());
		const before = await Promise.all([snapshot(file), snapshot(artifact)]);

		const result = await runGcCommand({ flags: { agentDir: root, compress: true, apply: true } });

		expect(result.compress).toMatchObject({
			supported: true,
			method,
			sessions: 1,
			wouldCompress: 2,
			compressed: 2,
			errors: [],
		});
		expect(result.compress?.allocatedAfter).toBeLessThan(result.compress?.allocatedBefore ?? 0);
		for (const [index, target] of [file, artifact].entries()) {
			const after = await snapshot(target);
			expect(after.bytes).toBe(before[index].bytes);
			expect(after.mtimeNs).toBe(before[index].mtimeNs);
			expect(after.allocated).toBeLessThan(after.size);
		}
		expect((await fs.readdir(path.dirname(file))).filter(name => name.startsWith(".omp-gc-compress-"))).toEqual([]);

		const rerun = await runGcCommand({ flags: { agentDir: root, compress: true, apply: true } });
		expect(rerun.compress).toMatchObject({ wouldCompress: 0, compressed: 0 });
	});

	test.skipIf(!apfsCompresses)("a failed batch still counts its files as allocated afterwards", async () => {
		const { file, artifact } = await writeIdleSession(Bun.randomUUIDv7());
		const artifactBefore = await snapshot(artifact);
		// A read-only artifact dir cannot hold the scratch copy, so only the transcript compresses.
		await fs.chmod(path.dirname(artifact), 0o555);
		let result: GcResult;
		try {
			result = await runGcCommand({ flags: { agentDir: root, compress: true, apply: true } });
		} finally {
			await fs.chmod(path.dirname(artifact), 0o755);
		}

		expect(result.compress).toMatchObject({ wouldCompress: 2, compressed: 1 });
		expect(result.compress?.errors).toHaveLength(1);
		const transcriptAfter = (await fs.stat(file)).blocks * 512;
		expect(result.compress?.allocatedAfter).toBe(transcriptAfter + artifactBefore.allocated);
		expect(await snapshot(artifact)).toEqual(artifactBefore);
	});

	test.skipIf(!compresses)(
		"the background run compresses idle sessions, then waits a day before running again",
		async () => {
			const { file, artifact } = await writeIdleSession(Bun.randomUUIDv7());
			const logPath = path.join(root, GC_AUTO_COMPRESS_LOG);

			const child = await scheduleGcAutoCompress(root);
			expect(await child?.exited).toBe(0);
			for (const target of [file, artifact]) {
				const after = await snapshot(target);
				expect(after.allocated).toBeLessThan(after.size);
			}
			expect(await Bun.file(logPath).text()).toContain("compress: 2/2 files in 1 sessions");

			expect(await scheduleGcAutoCompress(root)).toBeUndefined();

			const lastRun = (Date.now() - GC_AUTO_COMPRESS_INTERVAL_MS - 60_000) / 1000;
			await fs.utimes(logPath, lastRun, lastRun);
			const next = await scheduleGcAutoCompress(root);
			expect(await next?.exited).toBe(0);
			expect(await Bun.file(logPath).text()).toContain("compress: 0/0 files in 0 sessions");
		},
		60_000,
	);

	test.skipIf(!compresses)(
		"simultaneous launches start one background run and keep its summary",
		async () => {
			await writeIdleSession(Bun.randomUUIDv7());
			const logPath = path.join(root, GC_AUTO_COMPRESS_LOG);
			const lastRun = (Date.now() - GC_AUTO_COMPRESS_INTERVAL_MS - 60_000) / 1000;
			await Bun.write(logPath, "previous run\n");
			await fs.utimes(logPath, lastRun, lastRun);

			const launched = (await Promise.all([1, 2, 3].map(() => scheduleGcAutoCompress(root)))).filter(
				child => child !== undefined,
			);

			expect(launched).toHaveLength(1);
			expect(await launched[0].exited).toBe(0);
			const log = await Bun.file(logPath).text();
			expect(log).toContain("compress: 2/2 files in 1 sessions");
			expect(log).not.toContain("GC already running");
		},
		60_000,
	);

	test.skipIf(supported)("the background run never starts without filesystem compression", async () => {
		const { file } = await writeIdleSession(Bun.randomUUIDv7());
		const before = await snapshot(file);

		expect(await scheduleGcAutoCompress(root)).toBeUndefined();
		expect(await Bun.file(path.join(root, GC_AUTO_COMPRESS_LOG)).text()).toContain("compress skipped: unsupported");
		expect(await snapshot(file)).toEqual(before);
	});
});

describe("offline mail GC", () => {
	test("dry-run reports only TTL-expired mail, then apply preserves unexpired mail", async () => {
		const now = Date.now();
		setSystemTime(now);
		const from = {
			sessionId: "sender",
			name: "sender",
			shortId: "12345678",
			cwd: root,
			entryId: "sender-entry",
			class: "bypass",
		} as const;
		const records = [
			{ sessionId: "expired", sentAt: now - mailbox.OFFLINE_INBOX_TTL_MS - 1 },
			{ sessionId: "unexpired", sentAt: now },
			{ sessionId: "boundary", sentAt: now - mailbox.OFFLINE_INBOX_TTL_MS },
		];
		const files: string[] = [];
		for (const record of records) {
			await mailbox.enqueueOffline(
				record.sessionId,
				{ id: record.sessionId, from, body: record.sessionId, chain: [], sentAt: record.sentAt },
				{ now: record.sentAt },
			);
			const file = path.join(mailbox.mailboxDir(record.sessionId), `${record.sentAt}-${record.sessionId}.json`);
			files.push(file);
			if (record.sessionId !== "expired") await agePath(file, 90);
		}
		const flags = { agentDir: root, stale: true, staleRetainNewest: 100, staleRetainDays: 365 };
		const dry = await runGcCommand({ flags });
		expect(dry.stale).toMatchObject({ expiredMail: 1, wouldDelete: 1, deleted: 0, errors: [] });
		const bytes = (await fs.stat(files[0])).size;
		expect(dry.stale?.bytes).toBe(bytes);
		for (const file of files) expect(await Bun.file(file).exists()).toBe(true);
		const applied = await runGcCommand({ flags: { ...flags, apply: true } });
		expect(applied.stale).toMatchObject({ expiredMail: 1, deleted: 1, bytes, errors: [] });
		expect(await Bun.file(files[0]).exists()).toBe(false);
		for (const file of files.slice(1)) expect(await Bun.file(file).exists()).toBe(true);
	});

	test("a stopped session moved to another cwd keeps unexpired mail through stale apply", async () => {
		const originalAgentDir = getAgentDir();
		setAgentDir(root);
		try {
			const before = path.join(root, "before");
			const after = path.join(root, "after");
			await fs.mkdir(before);
			await fs.mkdir(after);
			const original = SessionManager.create(before);
			const sessionId = original.getSessionId();
			const oldFile = original.getSessionFile()!;
			try {
				await original.ensureOnDisk();
			} finally {
				await original.close();
			}
			await queueMail(sessionId, "retained", "mail queued before relocation");
			const inbox = mailbox.mailboxDir(sessionId);
			const file = path.join(inbox, (await fs.readdir(inbox))[0]);
			await agePath(file);
			// No messaging service is running during resume/move.
			const resumed = await SessionManager.open(oldFile, undefined, undefined, { suppressBreadcrumb: true });
			try {
				await resumed.moveTo(after);
				expect(resumed.getSessionId()).toBe(sessionId);
				expect(resumed.getSessionFile()).not.toBe(oldFile);
				expect(await Bun.file(resumed.getSessionFile()!).exists()).toBe(true);
				expect(await Bun.file(oldFile).exists()).toBe(false);
			} finally {
				await resumed.close();
			}
			const result = await runGcCommand({ flags: { agentDir: root, stale: true, apply: true } });
			expect(result.stale).toMatchObject({ expiredMail: 0, wouldDelete: 0, deleted: 0, errors: [] });
			expect((await mailbox.drainOffline(sessionId)).map(item => item.message.id)).toEqual(["retained"]);
		} finally {
			setAgentDir(originalAgentDir);
		}
	});
});

test("mail cleanup failure after archive still cleans history and stats for that archived session", async () => {
	const session = await writeSession(root, "project", "cleanup-failure", "complete", { ageDays: 90 });
	const historyPath = getHistoryDbPath(root);
	await fs.mkdir(path.dirname(historyPath), { recursive: true });
	const history = new Database(historyPath);
	history.run("CREATE TABLE history (id INTEGER PRIMARY KEY, prompt TEXT, session_id TEXT)");
	history.run("INSERT INTO history VALUES (1, 'old prompt', 'cleanup-failure')");
	history.close();
	const statsPath = path.join(root, "stats.db");
	const stats = new Database(statsPath);
	stats.run("CREATE TABLE messages (session_file TEXT)");
	stats.run("INSERT INTO messages VALUES (?)", [session]);
	stats.close();
	spyOn(mailbox, "retireOfflineMailbox").mockRejectedValueOnce(new Error("mail cleanup denied"));
	const result = await runGcCommand({
		flags: {
			agentDir: root,
			archive: true,
			apply: true,
			coldArchiveAfterDays: 0,
			retainNewestGlobal: 0,
			retainNewestPerCwd: 0,
		},
	});
	expect(result.archive).toMatchObject({ archived: 1, historyRowsDeleted: 1, statsRowsDeleted: 1 });
	expect(result.archive?.errors).toContain(`${session}: mail cleanup denied`);
	expect(await Bun.file(session).exists()).toBe(false);
});
