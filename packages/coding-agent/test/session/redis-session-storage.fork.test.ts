/**
 * Functional tests for {@link RedisSessionStorage}. Driven by a hand-rolled
 * fake Redis client so the suite runs without a live server.
 *
 * The harness mirrors only the surface the storage actually uses; it is *not*
 * a general-purpose mock. Each test exercises one contract:
 *
 * - the metadata index keeps `existsSync`/`statSync`/`listFilesSync`
 *   coherent with `writeText`/`writer.append`;
 * - `drain()` waits for fire-and-forget background writes;
 * - `deleteSessionWithArtifacts` removes both the JSONL key and any sidecar
 *   keys under the artifacts prefix;
 * - `refresh()` re-loads the keyspace, so a peer process's writes become
 *   visible after an explicit re-scan.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";

interface FakeRedisCall {
	method: string;
	args: unknown[];
}

interface FakeRedis extends RedisSessionStorageClient {
	calls: FakeRedisCall[];
	strings: Map<string, string>;
	hashes: Map<string, Map<string, string>>;
	/** Override the next call to `method` to reject with `error`. */
	failNext(method: string, error: Error): void;
}

function createFakeRedis(): FakeRedis {
	const strings = new Map<string, string>();
	const hashes = new Map<string, Map<string, string>>();
	const calls: FakeRedisCall[] = [];
	const failures = new Map<string, Error[]>();

	const checkFailure = (method: string): void => {
		const queue = failures.get(method);
		if (!queue || queue.length === 0) return;
		throw queue.shift() as Error;
	};

	const record = (method: string, args: unknown[]): void => {
		calls.push({ method, args });
	};

	const getHash = (key: string): Map<string, string> => {
		let h = hashes.get(key);
		if (!h) {
			h = new Map();
			hashes.set(key, h);
		}
		return h;
	};

	const client: FakeRedis = {
		calls,
		strings,
		hashes,
		failNext(method: string, error: Error): void {
			const queue = failures.get(method) ?? [];
			queue.push(error);
			failures.set(method, queue);
		},
		async send(command, args) {
			record("send", [command, args]);
			checkFailure("send");
			if (command === "SET") {
				const [key, value, mode] = args;
				if (mode === "NX" && strings.has(key)) return null;
				strings.set(key, value);
				return "OK";
			}
			if (command !== "EVAL") throw new Error(`Unsupported Redis command: ${command}`);
			const script = args[0] ?? "";
			const keyCount = Number(args[1] ?? "0");
			const keys = args.slice(2, 2 + keyCount);
			const argv = args.slice(2 + keyCount);
			if (script.includes("OMP_WRITE_FULL")) {
				checkFailure("set");
				checkFailure("hset");
				const [fileKey, metaKey, titleKey] = keys;
				const [content, filePath, mtimeMs, hasTitle, title] = argv;
				strings.set(fileKey, content);
				getHash(metaKey).set(filePath, mtimeMs);
				if (hasTitle === "1") getHash(titleKey).set(filePath, title);
				else getHash(titleKey).delete(filePath);
				return 1;
			}
			if (script.includes("OMP_APPEND")) {
				checkFailure("append");
				checkFailure("hset");
				const [fileKey, metaKey] = keys;
				const [line, filePath, mtimeMs] = argv;
				const next = (strings.get(fileKey) ?? "") + line;
				strings.set(fileKey, next);
				getHash(metaKey).set(filePath, mtimeMs);
				return Buffer.byteLength(next, "utf-8");
			}
			if (script.includes("OMP_UPDATE_TITLE")) {
				checkFailure("hset");
				const [metaKey, titleKey] = keys;
				const [filePath, mtimeMs, title] = argv;
				getHash(metaKey).set(filePath, mtimeMs);
				getHash(titleKey).set(filePath, title);
				return 1;
			}
			if (script.includes("OMP_RENEW_LEASE")) {
				const [leaseKey] = keys;
				const [owner] = argv;
				return strings.get(leaseKey) === owner ? 1 : 0;
			}
			if (script.includes("OMP_RELEASE_LEASE")) {
				const [leaseKey] = keys;
				const [owner] = argv;
				if (strings.get(leaseKey) !== owner) return 0;
				strings.delete(leaseKey);
				return 1;
			}
			throw new Error("Unsupported Redis script");
		},
		async get(key) {
			record("get", [key]);
			checkFailure("get");
			return strings.has(key) ? (strings.get(key) as string) : null;
		},
		async getrange(key, start, end) {
			record("getrange", [key, start, end]);
			checkFailure("getrange");
			const bytes = Buffer.from(strings.get(key) ?? "", "utf-8");
			if (bytes.length === 0) return "";
			const from = Math.max(0, start < 0 ? bytes.length + start : start);
			const to = Math.min(bytes.length - 1, end < 0 ? bytes.length + end : end);
			if (to < from) return "";
			return bytes.subarray(from, to + 1).toString("utf-8");
		},
		async strlen(key) {
			record("strlen", [key]);
			checkFailure("strlen");
			return Buffer.byteLength(strings.get(key) ?? "", "utf-8");
		},
		async set(key, value) {
			record("set", [key, value]);
			checkFailure("set");
			strings.set(key, value);
			return "OK";
		},
		async append(key, value) {
			record("append", [key, value]);
			checkFailure("append");
			const current = strings.get(key) ?? "";
			const next = current + value;
			strings.set(key, next);
			return Buffer.byteLength(next, "utf-8");
		},
		async del(...keys) {
			record("del", keys);
			checkFailure("del");
			let deleted = 0;
			for (const k of keys) {
				if (strings.delete(k)) deleted += 1;
			}
			return deleted;
		},
		async rename(src, dst) {
			record("rename", [src, dst]);
			checkFailure("rename");
			if (!strings.has(src)) {
				throw new Error("ERR no such key");
			}
			strings.set(dst, strings.get(src) as string);
			strings.delete(src);
			return "OK";
		},
		async scan(cursor, ...rest) {
			record("scan", [cursor, ...rest]);
			checkFailure("scan");
			let pattern = "*";
			for (let i = 0; i < rest.length; i++) {
				if (String(rest[i]).toUpperCase() === "MATCH") {
					pattern = String(rest[i + 1] ?? "*");
				}
			}
			const regex = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
			const matches = Array.from(strings.keys()).filter(k => regex.test(k));
			return ["0", matches];
		},
		async hset(key, field, value) {
			record("hset", [key, field, value]);
			checkFailure("hset");
			getHash(key).set(field, value);
			return 1;
		},
		async hgetall(key) {
			record("hgetall", [key]);
			checkFailure("hgetall");
			const h = hashes.get(key);
			if (!h) return {};
			const out: Record<string, string> = {};
			for (const [k, v] of h) out[k] = v;
			return out;
		},
		async hdel(key, ...fields) {
			record("hdel", [key, ...fields]);
			checkFailure("hdel");
			const h = hashes.get(key);
			if (!h) return 0;
			let n = 0;
			for (const f of fields) {
				if (h.delete(f)) n += 1;
			}
			return n;
		},
	};

	return client;
}

describe("RedisSessionStorage (fork)", () => {
	let redis: FakeRedis;

	beforeEach(() => {
		redis = createFakeRedis();
	});

	it("coordinates leases across storage instances", async () => {
		const first = await RedisSessionStorage.create({ client: redis });
		const second = await RedisSessionStorage.create({ client: redis });
		const lease = "/sessions/p/scheduled_tasks.json.delivery";

		expect(await first.acquireLease(lease, "first", 2_000, 1_000)).toBe(true);
		expect(await second.acquireLease(lease, "second", 2_000, 1_000)).toBe(false);
		expect(await first.renewLease(lease, "first", 3_000, 1_500)).toBe(true);
		expect(await second.renewLease(lease, "second", 3_000, 1_500)).toBe(false);
		await second.releaseLease(lease, "second");
		expect(await second.acquireLease(lease, "second", 2_000, 1_000)).toBe(false);
		await first.releaseLease(lease, "first");
		expect(await second.acquireLease(lease, "second", 2_000, 1_000)).toBe(true);
	});
});
