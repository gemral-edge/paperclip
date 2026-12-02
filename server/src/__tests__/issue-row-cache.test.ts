import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { companies, createDb, issues } from "@paperclipai/db";
import { selectIssueRows } from "../services/issue-row-cache.ts";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// Guard for GEM-3129: the issue list pulled every full row on each refetch (~4GB/day of pooler egress).
describe("issue list egress", () => {
  it("list goes through the row cache instead of select *", () => {
    const src = readFileSync(new URL("../services/issues.ts", import.meta.url), "utf8");
    const list = src.slice(src.indexOf("    list: async (companyId: string"), src.indexOf("    countUnreadTouchedByUser:"));
    expect(list).toContain("selectIssueRows(db,");
    expect(list).not.toMatch(/\.select\(\)\s*\.from\(issues\)/);
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("selectIssueRows", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const open = and(eq(issues.companyId, companyId), ne(issues.status, "done"));
  const order = [asc(issues.title)];
  const direct = () => db.select().from(issues).where(open).orderBy(...order);

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-row-cache-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "TCACHE",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values(
      ids.map((id, i) => ({ id, companyId, title: `issue ${i}`, description: "x".repeat(50), status: "todo", priority: "medium" })),
    );
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("reuses unchanged rows and downloads only the changed one", async () => {
    const first = await selectIssueRows(db, open, order);
    expect(first).toEqual(await direct());

    // Raw SQL that leaves updated_at alone must still be seen.
    await db.execute(sql`update issues set description = 'changed' where id = ${ids[1]}`);
    const second = await selectIssueRows(db, open, order);
    expect(second).toEqual(await direct());
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    expect(second[1].description).toBe("changed");
    expect(second[2]).toBe(first[2]);
  });

  it("drops rows that leave the filter or are deleted, and follows order", async () => {
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, ids[0]));
    await db.update(issues).set({ title: "issue 9" }).where(eq(issues.id, ids[1]));
    expect((await selectIssueRows(db, open, order)).map((r) => r.id)).toEqual([ids[2], ids[1]]);
    await db.delete(issues).where(eq(issues.id, ids[2]));
    expect(await selectIssueRows(db, open, order)).toEqual(await direct());
  });
});
