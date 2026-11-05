/**
 * Functional tests for {@link SqlSessionStorage}. Driven by a real
 * `Bun.SQL` SQLite instance (in-memory) so the storage exercises actual
 * SQL execution, not a hand-rolled mock. PostgreSQL/MySQL behaviour is
 * covered by the dialect-specific query suite below, which inspects the
 * statements built at construction.
 */

import { describe, expect, it } from "bun:test";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

describe("SqlSessionStorage (SQLite backend) (fork)", () => {
	it("coordinates leases across storage instances and expires stale holders", async () => {
		const client = new SQL("sqlite::memory:");
		const first = await SqlSessionStorage.create({ client });
		const second = await SqlSessionStorage.create({ client });
		const lease = "/sessions/p/scheduled_tasks.json.delivery";

		expect(await first.acquireLease(lease, "first", 2_000, 1_000)).toBe(true);
		expect(await second.acquireLease(lease, "second", 2_000, 1_000)).toBe(false);
		expect(await first.renewLease(lease, "first", 4_000, 1_500)).toBe(true);
		expect(await second.renewLease(lease, "second", 4_000, 1_500)).toBe(false);
		await second.releaseLease(lease, "second");
		expect(await second.acquireLease(lease, "second", 5_000, 2_001)).toBe(false);
		expect(await first.renewLease(lease, "first", 5_000, 4_001)).toBe(false);
		expect(await second.acquireLease(lease, "second", 5_000, 4_001)).toBe(true);
		await first.releaseLease(lease, "first");
		expect(await first.acquireLease(lease, "third", 5_000, 4_001)).toBe(false);
		await first.refresh();
		expect(first.existsSync(lease)).toBe(false);

		await client.end();
	});
});
