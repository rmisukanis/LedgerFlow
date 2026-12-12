import { Router, type IRouter } from "express";
import { desc, eq } from "drizzle-orm";
import { db, reconcileLinesTable, reconcileSessionsTable } from "@workspace/db";
import { getAuthorizedClient, getStoredToken, queryQuickBooks, QbNotConnectedError, QbUpstreamError } from "../lib/qb-client";

const router: IRouter = Router();
const UNDEPOSITED_FUNDS = "4";

interface QbHit {
  entity: "Deposit" | "Purchase" | "Payment" | "Invoice";
  id: string;
  date: string;
  name: string;
  docNumber: string;
  amountCents: number;
}

function cents(value: unknown) {
  const amount = Number(value ?? Number.NaN);
  return Number.isFinite(amount) ? Math.round(amount * 100) : Number.NaN;
}

function money(centsValue: number) {
  return (centsValue / 100).toFixed(2);
}

function isoDate(value: string) {
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return "";
  return `${match[3]}-${match[1].padStart(2, "0")}-${match[2].padStart(2, "0")}`;
}

function dayNumber(iso: string) {
  const [year, month, day] = iso.split("-").map(Number);
  return Date.UTC(year, month - 1, day) / 86400000;
}

function listOf(body: Record<string, unknown>, name: string) {
  const rows = body[name];
  if (Array.isArray(rows)) return rows as Record<string, unknown>[];
  if (rows && typeof rows === "object") return [rows as Record<string, unknown>];
  return [];
}

function refName(value: unknown) {
  const ref = value as { name?: string } | undefined;
  return String(ref?.name ?? "");
}

function haystack(value: string) {
  return value.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

function compressed(value: string) {
  return haystack(value).replace(/ /g, "");
}

function nameScore(description: string, name: string) {
  if (!description || !name) return 0;
  const hay = compressed(description);
  const key = compressed(name);
  if (!hay || !key) return 0;
  let score = 0;
  if (hay.includes(key) || key.includes(hay)) score += 4;
  const parts = haystack(name).split(" ").filter(Boolean);
  if (parts.length >= 2) {
    const lastFirst = parts[parts.length - 1] + parts[0].slice(0, 3);
    const firstLast = parts[0].slice(0, 3) + parts[parts.length - 1];
    if (hay.includes(lastFirst) || hay.includes(firstLast)) score += 3;
  }
  for (const part of parts) {
    if (part.length >= 4 && hay.includes(part)) score += 1;
  }
  return score;
}

function grokError(body: Record<string, unknown>) {
  const error = body.error;
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object" && typeof (error as { message?: string }).message === "string") return (error as { message: string }).message;
  return "The model did not answer.";
}

async function grokModel(base: string, key: string) {
  const chosen = process.env.GROK_MODEL?.trim();
  if (chosen) return chosen;
  const response = await fetch(`${base}/models`, { headers: { Authorization: `Bearer ${key}` } });
  const body = await response.json() as { data?: { id?: string }[] };
  const ids = (body.data ?? []).map(item => String(item.id ?? "")).filter(id => id.startsWith("grok-") && !/image|video|voice/i.test(id));
  if (!response.ok || !ids[0]) throw new Error("This Grok key has no chat model. Set GROK_MODEL in .env.");
  return ids[0];
}

function responseText(body: Record<string, unknown>) {
  if (typeof body.output_text === "string" && body.output_text.trim()) return body.output_text;
  const output = Array.isArray(body.output) ? body.output : [];
  const parts: string[] = [];
  for (const item of output) {
    const content = (item as { content?: { text?: string }[] }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) if (part?.text) parts.push(part.text);
  }
  if (parts.length > 0) return parts.join("\n");
  const choices = body.choices as { message?: { content?: string } }[] | undefined;
  return choices?.[0]?.message?.content ?? "";
}

function interactionText(body: Record<string, unknown>) {
  if (typeof body.output_text === "string" && body.output_text.trim()) return body.output_text;
  const steps = Array.isArray(body.steps) ? body.steps : [];
  const parts: string[] = [];
  for (const step of steps) {
    const content = (step as { content?: { type?: string; text?: string }[] }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) if (block?.text) parts.push(block.text);
  }
  return parts.join("\n");
}

const MATCH_INSTRUCTION = "You match bank deposits to QuickBooks. Date may be weeks or months apart — do not require the same day. Prefer an Undeposited Funds Payment whose amount matches and whose customer name fits the bank description. If none, pick an open Invoice of that amount using the description vs customer. Reply with JSON only: {\"picks\":[{\"id\":number,\"entity\":\"Payment\"|\"Invoice\"|\"\",\"qbId\":\"\",\"confidence\":\"high\"|\"low\",\"note\":\"\"}]}. id is the statement line id. qbId is the QuickBooks Id, not DocNumber. Choose only from that line's candidates. Leave entity blank when you cannot tell. Use high only when description and customer clearly agree.";

async function askGrok(user: string) {
  const key = process.env.GROK_API_KEY?.trim() ?? "";
  if (!key) throw new Error("Add GROK_API_KEY to the .env file, then restart the API.");
  const base = (process.env.GROK_BASE_URL?.trim() || "https://api.x.ai/v1").replace(/\/$/, "");
  const model = await grokModel(base, key);
  const response = await fetch(`${base}/responses`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(120000),
    body: JSON.stringify({
      model,
      input: [
        { role: "system", content: MATCH_INSTRUCTION },
        { role: "user", content: user },
      ],
    }),
  });
  const body = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(grokError(body));
  return responseText(body);
}

async function askGemini(user: string) {
  const key = process.env.GOOGLE_API_KEY?.trim() || process.env.GEMINI_API_KEY?.trim() || "";
  if (!key) throw new Error("Add GEMINI_API_KEY to the .env file, then restart the API.");
  const model = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
  const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    signal: AbortSignal.timeout(120000),
    body: JSON.stringify({
      model,
      store: false,
      system_instruction: MATCH_INSTRUCTION,
      input: user,
      response_format: { type: "text", mime_type: "application/json" },
    }),
  });
  const body = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(grokError(body));
  const text = interactionText(body);
  if (!text.trim()) throw new Error("Gemini did not answer.");
  return text;
}

async function qbList(query: string, name: string) {
  const body = await queryQuickBooks(query);
  return listOf(body, name);
}

async function loadBooks(bankAccountId: string, start: string, end: string) {
  const [deposits, purchases, payments, invoices] = await Promise.all([
    qbList(`SELECT Id, TxnDate, TotalAmt, DepositToAccountRef FROM Deposit WHERE TxnDate >= '${start}' AND TxnDate <= '${end}' MAXRESULTS 1000`, "Deposit"),
    qbList(`SELECT Id, TxnDate, TotalAmt, AccountRef, EntityRef FROM Purchase WHERE TxnDate >= '${start}' AND TxnDate <= '${end}' MAXRESULTS 1000`, "Purchase"),
    qbList(`SELECT Id, TxnDate, TotalAmt, DepositToAccountRef, CustomerRef FROM Payment WHERE TxnDate >= '2000-01-01' MAXRESULTS 1000`, "Payment"),
    qbList(`SELECT Id, DocNumber, TxnDate, TotalAmt, Balance, CustomerRef FROM Invoice WHERE Balance > '0' MAXRESULTS 1000`, "Invoice"),
  ]);
  const register: QbHit[] = [
    ...deposits.filter(row => String((row.DepositToAccountRef as { value?: string } | undefined)?.value ?? "") === bankAccountId).map(row => ({
      entity: "Deposit" as const,
      id: String(row.Id ?? ""),
      date: String(row.TxnDate ?? ""),
      name: "",
      docNumber: "",
      amountCents: cents(row.TotalAmt),
    })),
    ...purchases.filter(row => String((row.AccountRef as { value?: string } | undefined)?.value ?? "") === bankAccountId).map(row => ({
      entity: "Purchase" as const,
      id: String(row.Id ?? ""),
      date: String(row.TxnDate ?? ""),
      name: refName(row.EntityRef),
      docNumber: "",
      amountCents: Math.abs(cents(row.TotalAmt)),
    })),
  ].filter(item => item.id && item.date && Number.isFinite(item.amountCents));
  const undeposited: QbHit[] = payments.filter(row => String((row.DepositToAccountRef as { value?: string } | undefined)?.value ?? "") === UNDEPOSITED_FUNDS).map(row => ({
    entity: "Payment" as const,
    id: String(row.Id ?? ""),
    date: String(row.TxnDate ?? ""),
    name: refName(row.CustomerRef),
    docNumber: "",
    amountCents: cents(row.TotalAmt),
  })).filter(item => item.id && Number.isFinite(item.amountCents));
  const openInvoices: QbHit[] = invoices.map(row => {
    const remaining = cents(row.Balance);
    return {
      entity: "Invoice" as const,
      id: String(row.Id ?? ""),
      date: String(row.TxnDate ?? ""),
      name: refName(row.CustomerRef),
      docNumber: String(row.DocNumber ?? "").trim(),
      amountCents: Number.isFinite(remaining) ? remaining : cents(row.TotalAmt),
    };
  }).filter(item => item.id && Number.isFinite(item.amountCents) && item.amountCents > 0);
  return { register, undeposited, openInvoices };
}

function toLine(row: typeof reconcileLinesTable.$inferSelect) {
  return {
    id: row.id,
    sessionId: row.sessionId,
    date: row.txnDate,
    description: row.description,
    amount: row.amount,
    category: row.category,
    flag: row.flag,
    status: row.status,
    matchKind: row.matchKind,
    qbEntity: row.qbEntity,
    qbId: row.qbId,
    qbName: row.qbName,
    reason: row.reason,
  };
}

function pickBest(hits: QbHit[], description: string) {
  if (hits.length === 0) return null;
  const scored = hits.map(item => ({ item, score: nameScore(description, item.name) })).sort((left, right) => right.score - left.score);
  if (scored.length === 1) return scored[0].item;
  if (scored[0].score > 0 && scored[0].score > scored[1].score) return scored[0].item;
  return null;
}

function parsePicks(rawText: string) {
  const raw = rawText.replace(/```json|```/g, "").trim();
  const jsonStart = raw.indexOf("{");
  const jsonEnd = raw.lastIndexOf("}");
  const parsed = JSON.parse(jsonStart >= 0 && jsonEnd > jsonStart ? raw.slice(jsonStart, jsonEnd + 1) : "{}") as { picks?: { id?: number; entity?: string; qbId?: string; confidence?: string; note?: string }[] };
  return parsed.picks ?? [];
}

router.get("/reconcile", async (req, res): Promise<void> => {
  const sessionId = Number(req.query.sessionId ?? 0);
  if (!sessionId) {
    const sessions = await db.select().from(reconcileSessionsTable).orderBy(desc(reconcileSessionsTable.id)).limit(20);
    res.json({ sessions });
    return;
  }
  const [session] = await db.select().from(reconcileSessionsTable).where(eq(reconcileSessionsTable.id, sessionId));
  if (!session) {
    res.status(404).json({ error: "That reconcile session is not in the database." });
    return;
  }
  const lines = await db.select().from(reconcileLinesTable).where(eq(reconcileLinesTable.sessionId, sessionId));
  res.json({ session, lines: lines.map(toLine) });
});

router.post("/reconcile", async (req, res): Promise<void> => {
  const bankAccountId = String(req.body?.bankAccountId ?? "").trim();
  const bankAccountName = String(req.body?.bankAccountName ?? "").trim();
  const fileName = String(req.body?.fileName ?? "").trim();
  const beginning = cents(req.body?.beginning);
  const ending = cents(req.body?.ending);
  const incoming = Array.isArray(req.body?.lines) ? req.body.lines as Record<string, unknown>[] : null;
  if (!bankAccountId || incoming == null || incoming.length === 0) {
    res.status(400).json({ error: "Choose a bank account and accept at least one statement line." });
    return;
  }
  if (!Number.isFinite(beginning) || !Number.isFinite(ending)) {
    res.status(400).json({ error: "Confirm the beginning and ending balances." });
    return;
  }
  const prepared: { txnDate: string; description: string; amount: string; category: string }[] = [];
  for (const [index, row] of incoming.entries()) {
    const date = isoDate(String(row.date ?? ""));
    const description = String(row.description ?? "").trim();
    const amount = cents(row.amount);
    const category = String(row.category ?? "").trim().toLowerCase();
    if (!date || !Number.isFinite(amount) || amount === 0 || (category !== "deposit" && category !== "withdrawal" && category !== "transfer")) {
      res.status(400).json({ error: `Row ${index + 1} needs a date, a signed amount, and a category. Nothing was saved.` });
      return;
    }
    prepared.push({ txnDate: date, description, amount: money(amount), category });
  }
  const [session] = await db.insert(reconcileSessionsTable).values({
    bankAccountId,
    bankAccountName,
    fileName,
    beginningBalance: money(beginning),
    endingBalance: money(ending),
    statementCount: prepared.length,
    status: "confirmed",
  }).returning();
  const lines = await db.insert(reconcileLinesTable).values(prepared.map(row => ({ ...row, sessionId: session.id }))).returning();
  res.json({ session, lines: lines.map(toLine) });
});

router.post("/reconcile/run", async (req, res): Promise<void> => {
  const sessionId = Number(req.body?.sessionId ?? 0);
  const provider = String(req.body?.provider ?? "grok");
  const label = provider === "gemini" ? "Gemini" : "Grok";
  if (!sessionId) {
    res.status(400).json({ error: "Accept the statement before starting the agent." });
    return;
  }
  if (provider !== "grok" && provider !== "gemini") {
    res.status(400).json({ error: "Choose Grok or Gemini." });
    return;
  }
  const token = await getStoredToken();
  const client = await getAuthorizedClient();
  if (!token || !client) {
    res.status(401).json({ error: "QuickBooks is not connected" });
    return;
  }
  const [session] = await db.select().from(reconcileSessionsTable).where(eq(reconcileSessionsTable.id, sessionId));
  if (!session) {
    res.status(404).json({ error: "That reconcile session is not in the database." });
    return;
  }
  const lines = await db.select().from(reconcileLinesTable).where(eq(reconcileLinesTable.sessionId, sessionId));
  if (lines.length === 0) {
    res.status(400).json({ error: "This statement has no transactions." });
    return;
  }
  const log: string[] = [];
  const dates = lines.map(line => line.txnDate).sort();
  const start = dates[0];
  const end = dates[dates.length - 1];
  await db.update(reconcileSessionsTable).set({ status: "running" }).where(eq(reconcileSessionsTable.id, sessionId));
  try {
    const books = await loadBooks(session.bankAccountId, start, end);
    const qbCount = books.register.length;
    log.push(`Statement has ${lines.length} transactions from ${start} to ${end}.`);
    log.push(`QuickBooks bank register has ${qbCount} deposit/purchase rows in that period.`);
    if (qbCount === lines.length) log.push("The number of bank transactions matches the statement.");
    else log.push(`Count mismatch: statement ${lines.length}, QuickBooks register ${qbCount}.`);

    const keys = new Map<string, number[]>();
    for (const line of lines) {
      const key = `${line.txnDate}|${line.amount}|${line.description.trim().toLowerCase()}`;
      keys.set(key, [...(keys.get(key) ?? []), line.id]);
    }
    const duplicateIds = new Set<number>();
    for (const ids of keys.values()) {
      if (ids.length < 2) continue;
      for (const id of ids) duplicateIds.add(id);
    }
    if (duplicateIds.size > 0) log.push(`Flagged ${duplicateIds.size} duplicate statement lines.`);
    else log.push("No duplicate statement lines.");

    const usedRegister = new Set<string>();
    const missingIds = new Set<number>();
    for (const line of lines) {
      const amount = Math.abs(cents(line.amount));
      const moneyIn = cents(line.amount) > 0;
      const hit = books.register.find(item => {
        if (usedRegister.has(`${item.entity}:${item.id}`)) return false;
        if (Math.abs(item.amountCents) !== amount) return false;
        if (moneyIn ? item.entity !== "Deposit" : item.entity !== "Purchase") return false;
        return Math.abs(dayNumber(line.txnDate) - dayNumber(item.date)) <= 14;
      });
      if (hit) usedRegister.add(`${hit.entity}:${hit.id}`);
      else missingIds.add(line.id);
    }
    if (missingIds.size > 0) log.push(`${missingIds.size} statement lines are not on the QuickBooks register.`);
    else log.push("Every statement line has a register row of the same amount within 14 days.");

    for (const line of lines) {
      const flags = [
        duplicateIds.has(line.id) ? "duplicate" : "",
        missingIds.has(line.id) ? "missing" : "",
      ].filter(Boolean).join(",");
      await db.update(reconcileLinesTable).set({ flag: flags }).where(eq(reconcileLinesTable.id, line.id));
    }

    const usedOpen = new Set<string>();
    let ufHits = 0;
    let invoiceHits = 0;
    const leftover: typeof lines = [];
    for (const line of lines) {
      if (line.category === "withdrawal" || line.category === "transfer") {
        await db.update(reconcileLinesTable).set({
          status: "skipped",
          matchKind: "later",
          reason: line.category === "transfer" ? "Transfers will be matched later." : "Withdrawals will be matched later.",
        }).where(eq(reconcileLinesTable.id, line.id));
        continue;
      }
      const amount = Math.abs(cents(line.amount));
      const ufPool = books.undeposited.filter(item => item.amountCents === amount && !usedOpen.has(`Payment:${item.id}`));
      const uf = pickBest(ufPool, line.description) ?? (ufPool.length === 1 ? ufPool[0] : null);
      if (uf) {
        usedOpen.add(`Payment:${uf.id}`);
        ufHits += 1;
        await db.update(reconcileLinesTable).set({
          status: "proposed",
          matchKind: "uf_payment",
          qbEntity: "Payment",
          qbId: uf.id,
          qbName: uf.name,
          reason: `Undeposited Funds Payment ${uf.id}${uf.name ? ` for ${uf.name}` : ""}. Date is not required.`,
        }).where(eq(reconcileLinesTable.id, line.id));
        continue;
      }
      const invoicePool = books.openInvoices.filter(item => item.amountCents === amount && !usedOpen.has(`Invoice:${item.id}`));
      const invoice = pickBest(invoicePool, line.description) ?? (invoicePool.length === 1 ? invoicePool[0] : null);
      if (invoice) {
        usedOpen.add(`Invoice:${invoice.id}`);
        invoiceHits += 1;
        await db.update(reconcileLinesTable).set({
          status: "proposed",
          matchKind: "invoice",
          qbEntity: "Invoice",
          qbId: invoice.id,
          qbName: invoice.name,
          reason: `Open invoice ${invoice.docNumber || invoice.id}${invoice.name ? ` for ${invoice.name}` : ""}. Nothing was in Undeposited Funds for this amount.`,
        }).where(eq(reconcileLinesTable.id, line.id));
        continue;
      }
      leftover.push(line);
    }
    log.push(`Matched ${ufHits} deposits to Undeposited Funds.`);
    log.push(`Matched ${invoiceHits} deposits to open invoices.`);
    log.push("Left withdrawals and transfers for later.");

    if (leftover.length > 0) {
      const packets = leftover.map(line => ({
        id: line.id,
        date: line.txnDate,
        description: line.description,
        amount: line.amount,
        candidates: [
          ...books.undeposited.filter(item => item.amountCents === Math.abs(cents(line.amount)) && !usedOpen.has(`Payment:${item.id}`)).slice(0, 12),
          ...books.openInvoices.filter(item => item.amountCents === Math.abs(cents(line.amount)) && !usedOpen.has(`Invoice:${item.id}`)).slice(0, 12),
        ].map(item => ({ entity: item.entity, qbId: item.id, date: item.date, name: item.name, docNumber: item.docNumber, amount: money(item.amountCents) })),
      }));
      log.push(`Asked ${label} about ${leftover.length} leftover deposit${leftover.length === 1 ? "" : "s"}.`);
      try {
        const rawText = provider === "gemini" ? await askGemini(JSON.stringify({ lines: packets })) : await askGrok(JSON.stringify({ lines: packets }));
        const picks = parsePicks(rawText);
        const byId = new Map(picks.map(pick => [Number(pick.id), pick]));
        let identified = 0;
        for (const line of leftover) {
          const packet = packets.find(item => item.id === line.id);
          const pick = byId.get(line.id);
          const entity = String(pick?.entity ?? "").trim();
          const qbId = String(pick?.qbId ?? "").trim();
          const allowed = packet?.candidates.find(item => item.entity === entity && item.qbId === qbId);
          const claim = allowed ? `${allowed.entity}:${allowed.qbId}` : "";
          if (allowed && pick?.confidence === "high" && !usedOpen.has(claim)) {
            usedOpen.add(claim);
            identified += 1;
            await db.update(reconcileLinesTable).set({
              status: "proposed",
              matchKind: allowed.entity === "Payment" ? "uf_payment" : "invoice",
              qbEntity: allowed.entity,
              qbId: allowed.qbId,
              qbName: allowed.name,
              reason: `${label}: ${String(pick.note ?? "").trim() || `matched ${allowed.entity} ${allowed.qbId}`}.`,
            }).where(eq(reconcileLinesTable.id, line.id));
            continue;
          }
          await db.update(reconcileLinesTable).set({
            status: "unmatched",
            matchKind: "stop",
            reason: String(pick?.note ?? "").trim()
              ? `${label}: ${pick?.note}`
              : "Could not match this deposit to Undeposited Funds or an open invoice.",
          }).where(eq(reconcileLinesTable.id, line.id));
        }
        log.push(`${label} identified ${identified}. ${leftover.length - identified} still need a person.`);
      } catch (err) {
        const message = err instanceof Error ? err.message : `${label} could not review leftover deposits.`;
        log.push(message);
        for (const line of leftover) {
          await db.update(reconcileLinesTable).set({
            status: "unmatched",
            matchKind: "stop",
            reason: `Could not match this deposit to Undeposited Funds or an open invoice. ${message}`,
          }).where(eq(reconcileLinesTable.id, line.id));
        }
      }
    }

    const next = await db.select().from(reconcileLinesTable).where(eq(reconcileLinesTable.sessionId, sessionId));
    const unmatchedDeposits = next.filter(line => line.category === "deposit" && line.status === "unmatched").length;
    const stopped = unmatchedDeposits > 0;
    if (stopped) log.push(`Stopped: ${unmatchedDeposits} deposit${unmatchedDeposits === 1 ? "" : "s"} could not be matched. Accept or reject the proposals below.`);
    else log.push("Every deposit was categorized. Accept or reject each proposal.");
    const summary = JSON.stringify({ log, qbCount, statementCount: lines.length, duplicates: duplicateIds.size, missing: missingIds.size });
    await db.update(reconcileSessionsTable).set({
      qbCount,
      status: stopped ? "stopped" : "ready",
      summary,
    }).where(eq(reconcileSessionsTable.id, sessionId));
    const [fresh] = await db.select().from(reconcileSessionsTable).where(eq(reconcileSessionsTable.id, sessionId));
    res.json({ session: fresh, lines: next.map(toLine), log });
  } catch (err) {
    await db.update(reconcileSessionsTable).set({ status: "stopped", summary: JSON.stringify({ log, error: err instanceof Error ? err.message : "The agent stopped." }) }).where(eq(reconcileSessionsTable.id, sessionId));
    if (err instanceof QbNotConnectedError) {
      res.status(401).json({ error: "QuickBooks is not connected", log });
      return;
    }
    const message = err instanceof QbUpstreamError ? err.message : err instanceof Error ? err.message : "The reconcile agent could not finish.";
    res.status(502).json({ error: message, log });
  }
});

router.post("/reconcile/status", async (req, res): Promise<void> => {
  const id = Number(req.body?.id ?? 0);
  const status = String(req.body?.status ?? "").trim();
  if (!id || (status !== "accepted" && status !== "rejected")) {
    res.status(400).json({ error: "Send a line id and accepted or rejected." });
    return;
  }
  const [row] = await db.select().from(reconcileLinesTable).where(eq(reconcileLinesTable.id, id));
  if (!row) {
    res.status(404).json({ error: "That statement line is not in the database." });
    return;
  }
  const [updated] = await db.update(reconcileLinesTable).set({ status }).where(eq(reconcileLinesTable.id, id)).returning();
  res.json({ line: toLine(updated) });
});

export default router;
