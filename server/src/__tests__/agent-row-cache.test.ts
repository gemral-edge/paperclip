import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import { agents, companies, createDb } from "@paperclipai/db";
import { selectAllAgentRows } from "../services/agent-row-cache.ts";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// Guard: the scheduler tick pulled every full agent row every 30s (~0.34GB/day of pooler egress, 03/12/2026).
describe("scheduler tick egress", () => {
  it("tickTimers reads agents through the row cache instead of select *", () => {
    const src = readFileSync(new URL("../services/heartbeat.ts", import.meta.url), "utf8");
    const tick = src.slice(src.indexOf("    tickTimers: async ("));
    expect(tick).toContain("selectAllAgentRows(db, tx)");
    expect(src).not.toMatch(/\.select\(\)\s*\.from\(agents\)\s*[;)]/);
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("selectAllAgentRows", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const byId = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
  const direct = () => db.select().from(agents).orderBy(asc(agents.id));

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-row-cache-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "ACACHE",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values(
      ids.map((id, i) => ({ id, companyId, name: `agent ${i}`, role: "engineer", adapterType: "process" })),
    );
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("reuses unchanged rows, downloads the changed one, drops the deleted one", async () => {
    const first = byId(await selectAllAgentRows(db));
    expect(first).toEqual(byId(await direct()));

    // Raw SQL that leaves updated_at alone must still be seen.
    const changed = first[1].id;
    await db.execute(sql`update agents set last_heartbeat_at = now() where id = ${changed}`);
    const second = byId(await selectAllAgentRows(db));
    expect(second).toEqual(byId(await direct()));
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);

    await db.delete(agents).where(eq(agents.id, first[2].id));
    const third = byId(await db.transaction((tx) => selectAllAgentRows(db, tx)));
    expect(third).toEqual(byId(await direct()));
    expect(third).toHaveLength(2);
  });
});
