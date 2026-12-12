import { integer, numeric, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

export const reconcileSessionsTable = pgTable("reconcile_sessions", {
  id: serial("id").primaryKey(),
  bankAccountId: text("bank_account_id").notNull(),
  bankAccountName: text("bank_account_name").notNull().default(""),
  fileName: text("file_name").notNull().default(""),
  beginningBalance: numeric("beginning_balance", { precision: 14, scale: 2 }).notNull(),
  endingBalance: numeric("ending_balance", { precision: 14, scale: 2 }).notNull(),
  statementCount: integer("statement_count").notNull().default(0),
  qbCount: integer("qb_count").notNull().default(0),
  status: text("status").notNull().default("confirmed"),
  summary: text("summary").notNull().default(""),
  storedAt: timestamp("stored_at", { withTimezone: true }).notNull().defaultNow(),
});

export const reconcileLinesTable = pgTable("reconcile_lines", {
  id: serial("id").primaryKey(),
  sessionId: integer("session_id").notNull(),
  txnDate: text("txn_date").notNull(),
  description: text("description").notNull(),
  amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
  category: text("category").notNull(),
  flag: text("flag").notNull().default(""),
  status: text("status").notNull().default("pending"),
  matchKind: text("match_kind").notNull().default(""),
  qbEntity: text("qb_entity").notNull().default(""),
  qbId: text("qb_id").notNull().default(""),
  qbName: text("qb_name").notNull().default(""),
  reason: text("reason").notNull().default(""),
  storedAt: timestamp("stored_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ReconcileSession = typeof reconcileSessionsTable.$inferSelect;
export type ReconcileLine = typeof reconcileLinesTable.$inferSelect;
