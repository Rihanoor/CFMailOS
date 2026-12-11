import { and, asc, desc, eq, gt, lt, or, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { badRequest } from "./errors";

/**
 * Resend-style cursor pagination: `limit` (1-100, default 20), `after` / `before`
 * set to the id of an item from a previous page. Results are newest first.
 */
export interface PageQuery {
  limit: number;
  after?: string;
  before?: string;
}

export function parsePageQuery(query: Record<string, string | undefined>, defaultLimit = 20): PageQuery {
  const limit = query.limit === undefined ? defaultLimit : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw badRequest("`limit` must be an integer between 1 and 100.", "invalid_parameter");
  if (query.after && query.before) throw badRequest("Use either `after` or `before`, not both.", "invalid_parameter");
  return { limit, after: query.after || undefined, before: query.before || undefined };
}

interface Cursorable {
  id: SQLiteColumn;
  createdAt: SQLiteColumn;
}

/** Builds the WHERE fragment and ORDER BY for a cursor whose row has `createdAt` and `id`. */
export function cursorClause(table: Cursorable, page: PageQuery, cursor: { id: string; createdAt: Date } | null): { where: SQL | undefined; order: SQL[]; reverse: boolean } {
  if (page.before && cursor) {
    return {
      where: or(gt(table.createdAt, cursor.createdAt), and(eq(table.createdAt, cursor.createdAt), gt(table.id, cursor.id))),
      order: [asc(table.createdAt), asc(table.id)],
      reverse: true,
    };
  }
  const where = page.after && cursor ? or(lt(table.createdAt, cursor.createdAt), and(eq(table.createdAt, cursor.createdAt), lt(table.id, cursor.id))) : undefined;
  return { where, order: [desc(table.createdAt), desc(table.id)], reverse: false };
}

export function finishPage<T>(rows: T[], page: PageQuery, reverse: boolean): { data: T[]; has_more: boolean } {
  const has_more = rows.length > page.limit;
  const data = rows.slice(0, page.limit);
  if (reverse) data.reverse();
  return { data, has_more };
}
