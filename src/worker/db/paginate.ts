import { and, eq, type SQL } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { badRequest } from "../lib/errors";
import { cursorClause, finishPage, type PageQuery } from "../lib/pagination";
import type { Db } from "./client";

type PaginatedTable = SQLiteTable & { id: SQLiteColumn; createdAt: SQLiteColumn };

/** Cursor pagination over any table with `id` and `createdAt`, newest first. */
export async function paginate<T extends PaginatedTable>(db: Db, table: T, scope: SQL | undefined, page: PageQuery): Promise<{ data: T["$inferSelect"][]; has_more: boolean }> {
  const cursorId = page.after ?? page.before;
  let cursor: { id: string; createdAt: Date } | null = null;
  if (cursorId) {
    const [row] = await db.select({ id: table.id, createdAt: table.createdAt }).from(table as SQLiteTable).where(and(scope, eq(table.id, cursorId))).limit(1);
    if (!row) throw badRequest("The cursor passed in `after` or `before` was not found.", "invalid_parameter");
    cursor = row as { id: string; createdAt: Date };
  }
  const clause = cursorClause(table, page, cursor);
  const rows = await db.select().from(table as SQLiteTable).where(and(scope, clause.where)).orderBy(...clause.order).limit(page.limit + 1);
  return finishPage(rows as T["$inferSelect"][], page, clause.reverse);
}
