import { Router, type IRouter } from "express";
import { and, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import { bankingFeedLinesTable, db, qbAuditTable, qbDocumentsTable } from "@workspace/db";
import { escapeQbString, getAuthorizedClient, getQbApiBase, getStoredToken, queryQuickBooks, QbNotConnectedError, QbUpstreamError } from "../lib/qb-client";

const router: IRouter = Router();
const UNDEPOSITED_FUNDS = "4";
const ACCOUNTING_FIXES = "Accounting Fixes";
const DAY = 4;

type FeedRow = typeof bankingFeedLinesTable.$inferSelect;

interface Candidate {
  entity: "Deposit" | "Purchase" | "Payment" | "Bill" | "Invoice"
  id: string
  date: string
  name: string
  docNumber: string
  customerId: string
  amountCents: number
}

function cents(value: unknown) {
  const amount = Number(value ?? Number.NaN);
  return Number.isFinite(amount) ? Math.round(amount * 100) : Number.NaN;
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

function closeEnough(left: string, right: string) {
  if (!left || !right) return false;
  return Math.abs(dayNumber(left) - dayNumber(right)) <= DAY;
}

function shiftDate(iso: string, days: number) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

function lineKey(bankAccountId: string, date: string, description: string, amountCents: number) {
  return `${bankAccountId}|${date}|${description.trim().toLowerCase()}|${amountCents}`;
}

function refName(value: unknown) {
  const ref = value as { name?: string } | undefined;
  return String(ref?.name ?? "");
}

function toResponse(row: FeedRow) {
  return {
    id: row.id,
    bankAccountId: row.bankAccountId,
    bankAccountName: row.bankAccountName,
    date: row.txnDate,
    description: row.description,
    amount: row.amount,
    status: row.status,
    action: row.action,
    qbEntity: row.qbEntity,
    qbId: row.qbId,
    reason: row.reason,
  };
}

function listOf(body: Record<string, unknown>, name: string) {
  const rows = body[name];
  if (Array.isArray(rows)) return rows as Record<string, unknown>[];
  if (rows && typeof rows === "object") return [rows as Record<string, unknown>];
  return [];
}

function amountFits(item: { amountCents: number }, amount: number) {
  return item.amountCents === amount || Math.abs(item.amountCents - amount) <= Math.max(100, Math.round(amount * 0.05));
}

function haystack(value: string) {
  return value.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

function compressed(value: string) {
  return haystack(value).replace(/ /g, "");
}

function nameKeys(name: string) {
  const parts = haystack(name).split(" ").filter(Boolean);
  const keys = [compressed(name)];
  if (parts.length >= 2) {
    keys.push(parts[parts.length - 1] + parts[0].slice(0, 3));
    keys.push(parts[0].slice(0, 3) + parts[parts.length - 1]);
  }
  return keys.filter(key => key.length >= 4);
}

function invoiceFromDescription(line: FeedRow, options: Candidate[]) {
  const invoices = options.filter(item => item.entity === "Invoice");
  if (invoices.length === 0) return undefined;
  const hay = compressed(line.description);
  const scored = invoices.map(item => {
    let score = 0;
    const doc = item.docNumber.trim().toLowerCase();
    if (doc.length >= 3 && hay.includes(doc)) score += 4;
    for (const key of nameKeys(item.name)) {
      if (hay.includes(key) || key.includes(hay)) score += 2;
      for (let i = 0; i <= key.length - 6; i++) if (hay.includes(key.slice(i, i + 6))) score += 1;
    }
    return { item, score };
  }).filter(row => row.score > 0).sort((a, b) => b.score - a.score);
  if (scored.length === 0) return undefined;
  if (scored[1] && scored[0].score === scored[1].score) return undefined;
  return scored[0].item;
}

function allowedPick(line: FeedRow, candidates: Candidate[], pick: { id?: number; entity?: string; qbId?: string } | undefined, openItems: boolean) {
  const options = optionsFor(line, candidates, openItems);
  const entity = String(pick?.entity ?? "").trim().toLowerCase();
  const qbId = String(pick?.qbId ?? "").trim();
  const alt = String(pick?.id ?? "").trim();
  const allowed = options.find(item => {
    if (entity && item.entity.toLowerCase() !== entity) return false;
    return item.id === qbId || item.docNumber === qbId || item.id === alt || item.docNumber === alt;
  });
  if (allowed && entity) return allowed;
  return invoiceFromDescription(line, options);
}

function toCandidate(item: Candidate) {
  return { entity: item.entity, id: item.id, date: item.date, name: item.name, docNumber: item.docNumber, customerId: item.customerId, amount: (item.amountCents / 100).toFixed(2) };
}

function grokCandidate(item: Candidate) {
  return { entity: item.entity, qbId: item.id, date: item.date, name: item.name, docNumber: item.docNumber, customerId: item.customerId, amount: (item.amountCents / 100).toFixed(2) };
}

async function loadCandidates(bankAccountId: string, start: string, end: string, openItems = false) {
  const [deposits, purchases, payments, bills, invoices] = await Promise.all([
    qbList(openItems
      ? `SELECT Id, TxnDate, TotalAmt, DepositToAccountRef FROM Deposit MAXRESULTS 1000`
      : `SELECT Id, TxnDate, TotalAmt, DepositToAccountRef FROM Deposit WHERE TxnDate >= '${start}' AND TxnDate <= '${end}' MAXRESULTS 1000`, "Deposit"),
    qbList(openItems
      ? `SELECT Id, TxnDate, TotalAmt, AccountRef, EntityRef FROM Purchase MAXRESULTS 1000`
      : `SELECT Id, TxnDate, TotalAmt, AccountRef, EntityRef FROM Purchase WHERE TxnDate >= '${start}' AND TxnDate <= '${end}' MAXRESULTS 1000`, "Purchase"),
    qbList(openItems
      ? `SELECT Id, TxnDate, TotalAmt, DepositToAccountRef, CustomerRef FROM Payment WHERE TxnDate >= '2000-01-01' MAXRESULTS 1000`
      : `SELECT Id, TxnDate, TotalAmt, DepositToAccountRef, CustomerRef FROM Payment WHERE TxnDate >= '${start}' AND TxnDate <= '${end}' MAXRESULTS 1000`, "Payment"),
    qbList(openItems
      ? `SELECT Id, TxnDate, Balance, VendorRef FROM Bill WHERE Balance > '0' MAXRESULTS 1000`
      : `SELECT Id, TxnDate, Balance, VendorRef FROM Bill WHERE TxnDate >= '${start}' AND TxnDate <= '${end}' AND Balance > '0' MAXRESULTS 1000`, "Bill"),
    qbList(openItems
      ? `SELECT Id, DocNumber, TxnDate, TotalAmt, Balance, CustomerRef FROM Invoice WHERE Balance > '0' MAXRESULTS 1000`
      : `SELECT Id, DocNumber, TxnDate, TotalAmt, Balance, CustomerRef FROM Invoice WHERE TxnDate >= '2000-01-01' AND TxnDate <= '${end}' AND Balance > '0' MAXRESULTS 1000`, "Invoice"),
  ]);
  return [
    ...deposits.filter(row => String((row.DepositToAccountRef as { value?: string } | undefined)?.value ?? "") === bankAccountId).map(row => ({ entity: "Deposit" as const, id: String(row.Id ?? ""), date: String(row.TxnDate ?? ""), name: "", docNumber: "", customerId: "", amountCents: cents(row.TotalAmt) })),
    ...purchases.filter(row => String((row.AccountRef as { value?: string } | undefined)?.value ?? "") === bankAccountId).map(row => ({ entity: "Purchase" as const, id: String(row.Id ?? ""), date: String(row.TxnDate ?? ""), name: refName(row.EntityRef), docNumber: "", customerId: "", amountCents: Math.abs(cents(row.TotalAmt)) })),
    ...payments.filter(row => String((row.DepositToAccountRef as { value?: string } | undefined)?.value ?? "") === UNDEPOSITED_FUNDS).map(row => ({ entity: "Payment" as const, id: String(row.Id ?? ""), date: String(row.TxnDate ?? ""), name: refName(row.CustomerRef), docNumber: "", customerId: String((row.CustomerRef as { value?: string } | undefined)?.value ?? ""), amountCents: cents(row.TotalAmt) })),
    ...bills.map(row => ({ entity: "Bill" as const, id: String(row.Id ?? ""), date: String(row.TxnDate ?? ""), name: refName(row.VendorRef), docNumber: "", customerId: "", amountCents: cents(row.Balance) })),
    ...invoices.map(row => {
      const remaining = cents(row.Balance);
      return { entity: "Invoice" as const, id: String(row.Id ?? ""), date: String(row.TxnDate ?? ""), name: refName(row.CustomerRef), docNumber: String(row.DocNumber ?? "").trim(), customerId: String((row.CustomerRef as { value?: string } | undefined)?.value ?? ""), amountCents: Number.isFinite(remaining) ? remaining : cents(row.TotalAmt) };
    }),
  ].filter(item => item.id && item.date && Number.isFinite(item.amountCents));
}

function optionsFor(line: FeedRow, candidates: Candidate[], openItems = false) {
  const amount = Math.abs(cents(line.amount));
  const moneyIn = cents(line.amount) > 0;
  const invoices = candidates.filter(item => item.entity === "Invoice" && amountFits(item, amount));
  const payments = candidates.filter(item => item.entity === "Payment" && amountFits(item, amount));
  const bills = candidates.filter(item => item.entity === "Bill" && amountFits(item, amount));
  const others = candidates.filter(item => {
    if (item.entity === "Invoice" || item.entity === "Payment" || item.entity === "Bill") return false;
    if (moneyIn ? item.entity !== "Deposit" : item.entity !== "Purchase") return false;
    if (!openItems && Math.abs(dayNumber(line.txnDate) - dayNumber(item.date)) > 14) return false;
    return amountFits(item, amount);
  });
  return [...invoices, ...payments, ...bills, ...others].slice(0, 20);
}

function actionFor(entity: string) {
  if (entity === "Deposit" || entity === "Purchase") return "already_on_register";
  if (entity === "Payment") return "link_payment";
  if (entity === "Invoice") return "invoice_payment";
  if (entity === "Bill") return "bill_payment";
  return "";
}

function grokError(body: Record<string, unknown>) {
  const error = body.error;
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object" && typeof (error as { message?: string }).message === "string") return (error as { message: string }).message;
  return "Grok did not answer.";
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

const MATCH_INSTRUCTION = "You match bank statement lines to QuickBooks records. Reply with JSON only: {\"picks\":[{\"id\":number,\"entity\":\"Deposit\"|\"Purchase\"|\"Payment\"|\"Bill\"|\"Invoice\"|\"\",\"qbId\":\"\",\"confidence\":\"high\"|\"low\",\"note\":\"\"}]}. id is the bank line's id. qbId is that line's candidate qbId (the QuickBooks Id), not DocNumber. Choose a record only from that line's candidates. If candidates includes Invoice rows, pick one Invoice — an open Invoice is valid with no Payment. Bank descriptions may be masked (ChoMar is Mark Cho, AmysBirdSan is Amy's Bird Sanctuary); use that text to pick among same-amount invoices. Do not leave entity and qbId blank, and do not say there are no candidates, when Invoice rows are listed. Use high when you pick that invoice.";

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

async function qbList(query: string, name: string) {
  const body = await queryQuickBooks(query);
  return listOf(body, name);
}

function decide(lines: FeedRow[], candidates: Candidate[]) {
  const decisions = new Map<number, { status: string; action: string; qbEntity: string; qbId: string; reason: string }>();
  const used = new Map<string, number>();
  for (const line of lines) {
    const amount = cents(line.amount);
    const moneyIn = amount > 0;
    const hits = candidates.filter(item => closeEnough(line.txnDate, item.date) && item.amountCents === Math.abs(amount) && (moneyIn ? item.entity === "Deposit" || item.entity === "Payment" || item.entity === "Invoice" : item.entity === "Purchase" || item.entity === "Bill"));
    const register = hits.filter(item => item.entity === "Deposit" || item.entity === "Purchase");
    const open = hits.filter(item => item.entity === "Payment" || item.entity === "Bill" || item.entity === "Invoice");
    const pool = register.length > 0 ? register : open;
    if (pool.length === 0) {
      decisions.set(line.id, { status: "needs_review", action: "", qbEntity: "", qbId: "", reason: "No QuickBooks record has this amount within 4 days." });
      continue;
    }
    if (pool.length > 1) {
      const names = pool.map(item => `${item.entity} ${item.id}`).join(", ");
      decisions.set(line.id, { status: "needs_review", action: "", qbEntity: "", qbId: "", reason: `More than one record fits: ${names}.` });
      continue;
    }
    const chosen = pool[0];
    const key = `${chosen.entity}:${chosen.id}`;
    const other = used.get(key);
    if (other != null) {
      const shared = `${chosen.entity} ${chosen.id} also fits another bank line.`;
      decisions.set(line.id, { status: "needs_review", action: "", qbEntity: "", qbId: "", reason: shared });
      decisions.set(other, { status: "needs_review", action: "", qbEntity: "", qbId: "", reason: shared });
      continue;
    }
    used.set(key, line.id);
    const onRegister = chosen.entity === "Deposit" || chosen.entity === "Purchase";
    decisions.set(line.id, {
      status: "matched",
      action: onRegister ? "already_on_register" : chosen.entity === "Payment" ? "link_payment" : chosen.entity === "Invoice" ? "invoice_payment" : "bill_payment",
      qbEntity: chosen.entity,
      qbId: chosen.id,
      reason: onRegister
        ? `${chosen.entity} ${chosen.id} is already on this bank account${chosen.name ? ` for ${chosen.name}` : ""}.`
        : chosen.entity === "Payment"
          ? `Payment ${chosen.id} is in Undeposited Funds${chosen.name ? ` for ${chosen.name}` : ""}.`
          : chosen.entity === "Invoice"
            ? `Invoice ${chosen.id} is still open${chosen.name ? ` for ${chosen.name}` : ""}.`
            : `Bill ${chosen.id} is still open${chosen.name ? ` for ${chosen.name}` : ""}.`,
    });
  }
  return decisions;
}

router.get("/banking-feed", async (req, res): Promise<void> => {
  const bankAccountId = String(req.query.bankAccountId ?? "").trim();
  const start = String(req.query.start ?? "").trim();
  const end = String(req.query.end ?? "").trim();
  if ((start && !/^\d{4}-\d{2}-\d{2}$/.test(start)) || (end && !/^\d{4}-\d{2}-\d{2}$/.test(end))) {
    res.status(400).json({ error: "Send start and end as YYYY-MM-DD." });
    return;
  }
  const filters = [];
  if (bankAccountId) filters.push(eq(bankingFeedLinesTable.bankAccountId, bankAccountId));
  if (start) filters.push(gte(bankingFeedLinesTable.txnDate, start));
  if (end) filters.push(lte(bankingFeedLinesTable.txnDate, end));
  const rows = await db.select().from(bankingFeedLinesTable).where(filters.length ? and(...filters) : undefined).orderBy(bankingFeedLinesTable.txnDate, bankingFeedLinesTable.id);
  res.json({ rows: rows.map(toResponse) });
});

router.post("/banking-feed", async (req, res): Promise<void> => {
  const bankAccountId = String(req.body?.bankAccountId ?? "").trim();
  const bankAccountName = String(req.body?.bankAccountName ?? "").trim();
  const incoming = Array.isArray(req.body?.rows) ? req.body.rows as Record<string, unknown>[] : null;
  if (!bankAccountId || !incoming || incoming.length === 0) {
    res.status(400).json({ error: "Choose a bank account and at least one statement line." });
    return;
  }
  const prepared = [];
  const seen = new Set<string>();
  for (const [index, row] of incoming.entries()) {
    const date = isoDate(String(row.date ?? ""));
    const description = String(row.description ?? "").trim();
    const amount = cents(row.amount);
    if (!date || !description || !Number.isFinite(amount) || amount === 0) {
      res.status(400).json({ error: `Row ${index + 1} needs a date, a description, and a non-zero amount. Nothing was saved.` });
      return;
    }
    const key = lineKey(bankAccountId, date, description, amount);
    if (seen.has(key)) {
      res.status(400).json({ error: `Row ${index + 1} repeats ${description} on ${date}. Nothing was saved.` });
      return;
    }
    seen.add(key);
    prepared.push({ bankAccountId, bankAccountName, txnDate: date, description, amount: (amount / 100).toFixed(2), lineKey: key });
  }
  const existing = await db.select({ lineKey: bankingFeedLinesTable.lineKey }).from(bankingFeedLinesTable).where(inArray(bankingFeedLinesTable.lineKey, prepared.map(row => row.lineKey)));
  if (existing.length > 0) {
    res.status(400).json({ error: "A line in this file is already saved for this bank account. Nothing was saved." });
    return;
  }
  const saved = await db.insert(bankingFeedLinesTable).values(prepared).returning();
  res.json({ rows: saved.map(toResponse) });
});

router.post("/banking-feed/match", async (req, res): Promise<void> => {
  const bankAccountId = String(req.body?.bankAccountId ?? "").trim();
  if (!bankAccountId) {
    res.status(400).json({ error: "Choose a bank account." });
    return;
  }
  const lines = await db.select().from(bankingFeedLinesTable).where(and(
    eq(bankingFeedLinesTable.bankAccountId, bankAccountId),
    inArray(bankingFeedLinesTable.status, ["unmatched", "needs_review", "matched"]),
  ));
  if (lines.length === 0) {
    res.json({ rows: [] });
    return;
  }
  const dates = lines.map(line => line.txnDate).sort();
  const start = shiftDate(dates[0], -DAY);
  const end = shiftDate(dates[dates.length - 1], DAY);
  const account = escapeQbString(bankAccountId);
  try {
    const candidates = await loadCandidates(bankAccountId, start, end);
    const decisions = decide(lines, candidates);
    for (const line of lines) {
      const next = decisions.get(line.id);
      if (!next) continue;
      await db.update(bankingFeedLinesTable).set(next).where(eq(bankingFeedLinesTable.id, line.id));
    }
    const rows = await db.select().from(bankingFeedLinesTable).where(eq(bankingFeedLinesTable.bankAccountId, bankAccountId)).orderBy(bankingFeedLinesTable.txnDate, bankingFeedLinesTable.id);
    res.json({
      rows: rows.map(toResponse),
      start,
      end,
      account,
      invoiceStart: "2000-01-01",
      invoiceEnd: end,
      invoices: candidates.filter(item => item.entity === "Invoice").map(toCandidate),
      lineCandidates: lines.map(line => ({ id: line.id, date: line.txnDate, description: line.description, amount: line.amount, candidates: optionsFor(line, candidates).map(toCandidate) })),
    });
  } catch (err) {
    if (err instanceof QbNotConnectedError) {
      res.status(401).json({ error: "QuickBooks is not connected" });
      return;
    }
    const message = err instanceof QbUpstreamError ? err.message : err instanceof Error ? err.message : "QuickBooks could not be searched.";
    res.status(502).json({ error: message });
  }
});

router.post("/banking-feed/review", async (req, res): Promise<void> => {
  const bankAccountId = String(req.body?.bankAccountId ?? "").trim();
  const provider = String(req.body?.provider ?? "grok");
  const label = provider === "gemini" ? "Gemini" : "Grok";
  if (provider !== "grok" && provider !== "gemini") {
    res.status(400).json({ error: "Choose Grok or Gemini." });
    return;
  }
  if (!bankAccountId) {
    res.status(400).json({ error: "Choose a bank account." });
    return;
  }
  const lines = await db.select().from(bankingFeedLinesTable).where(and(
    eq(bankingFeedLinesTable.bankAccountId, bankAccountId),
    eq(bankingFeedLinesTable.status, "needs_review"),
  ));
  if (lines.length === 0) {
    res.json({ rows: [], identified: 0, still: 0 });
    return;
  }
  try {
    const candidates = await loadCandidates(bankAccountId, "", "", true);
    const packets = lines.map(line => ({
      id: line.id,
      date: line.txnDate,
      description: line.description,
      amount: line.amount,
      flag: line.reason,
      candidates: optionsFor(line, candidates, true).map(grokCandidate),
    }));
    const rawText = provider === "gemini"
      ? await askGemini(JSON.stringify({ lines: packets }))
      : await askGrok(JSON.stringify({ lines: packets }));
    const raw = rawText.replace(/```json|```/g, "").trim();
    const jsonStart = raw.indexOf("{");
    const jsonEnd = raw.lastIndexOf("}");
    const parsed = JSON.parse(jsonStart >= 0 && jsonEnd > jsonStart ? raw.slice(jsonStart, jsonEnd + 1) : "{}") as { picks?: { id?: number; entity?: string; qbId?: string; confidence?: string; note?: string }[] };
    const picks = new Map((parsed.picks ?? []).map(pick => [Number(pick.id), pick]));
    const claimed = new Set<string>();
    let identified = 0;
    for (const line of lines) {
      const pick = picks.get(line.id) ?? parsed.picks?.find(item => optionsFor(line, candidates, true).some(option => option.id === String(item.qbId ?? "") || option.docNumber === String(item.qbId ?? "")));
      const note = String(pick?.note ?? "").trim();
      const allowed = allowedPick(line, candidates, pick, true);
      const entity = allowed?.entity ?? "";
      const qbId = allowed?.id ?? "";
      const claim = `${entity}:${qbId}`;
      if (allowed && !claimed.has(claim) && (pick?.confidence === "high" || allowed.entity === "Invoice" || allowed.entity === "Bill" || allowed.entity === "Payment")) {
        claimed.add(claim);
        identified += 1;
        await db.update(bankingFeedLinesTable).set({
          status: "matched",
          action: actionFor(entity),
          qbEntity: entity,
          qbId,
          reason: note && !/no candidates/i.test(note) ? `${label}: ${note}` : `${label} matched ${entity} ${qbId}.`,
        }).where(eq(bankingFeedLinesTable.id, line.id));
        continue;
      }
      if (note) await db.update(bankingFeedLinesTable).set({ reason: `${label}: ${note}` }).where(eq(bankingFeedLinesTable.id, line.id));
    }
    const rows = await db.select().from(bankingFeedLinesTable).where(eq(bankingFeedLinesTable.bankAccountId, bankAccountId)).orderBy(bankingFeedLinesTable.txnDate, bankingFeedLinesTable.id);
    res.json({
      rows: rows.map(toResponse),
      identified,
      still: lines.length - identified,
      invoiceStart: "",
      invoiceEnd: "",
      invoices: candidates.filter(item => item.entity === "Invoice").map(toCandidate),
      lineCandidates: packets.map(packet => ({ id: packet.id, date: packet.date, description: packet.description, amount: packet.amount, candidates: packet.candidates })),
    });
  } catch (err) {
    if (err instanceof QbNotConnectedError) {
      res.status(401).json({ error: "QuickBooks is not connected" });
      return;
    }
    const message = err instanceof QbUpstreamError ? err.message : err instanceof Error ? err.message : `${label} did not answer.`;
    res.status(502).json({ error: message });
  }
});

router.post("/banking-feed/delete", async (req, res): Promise<void> => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((id: unknown) => Number(id)).filter((id: number) => Number.isInteger(id)) : [];
  if (ids.length === 0) {
    res.status(400).json({ error: "Select at least one line to delete." });
    return;
  }
  const removed = await db.delete(bankingFeedLinesTable).where(inArray(bankingFeedLinesTable.id, ids)).returning({ id: bankingFeedLinesTable.id });
  res.json({ deleted: removed.map(row => row.id) });
});

router.post("/banking-feed/status", async (req, res): Promise<void> => {
  const id = Number(req.body?.id);
  const status = String(req.body?.status ?? "");
  if (!Number.isInteger(id) || (status !== "accepted" && status !== "excluded")) {
    res.status(400).json({ error: "Send a line id and accepted or excluded." });
    return;
  }
  const [row] = await db.select().from(bankingFeedLinesTable).where(eq(bankingFeedLinesTable.id, id));
  if (!row) {
    res.status(404).json({ error: "That line is not saved." });
    return;
  }
  if (status === "accepted" && row.status !== "matched") {
    res.status(400).json({ error: "Accept is only for a line with one matching QuickBooks record. Nothing was posted." });
    return;
  }
  const [saved] = await db.update(bankingFeedLinesTable).set({ status }).where(eq(bankingFeedLinesTable.id, id)).returning();
  res.json({ row: toResponse(saved) });
});

async function qbRequest(path: string, method: "GET" | "POST", body?: unknown) {
  const client = await getAuthorizedClient();
  const token = await getStoredToken();
  if (!client || !token) throw new QbNotConnectedError();
  const url = `${getQbApiBase()}/v3/company/${token.realmId}${path}?minorversion=75`;
  try {
    const response = await client.makeApiCall({
      url,
      method,
      headers: method === "POST"
        ? { Accept: "application/json", "Content-Type": "application/json" }
        : { Accept: "application/json" },
      body: method === "POST" ? body : undefined,
    });
    return (response.json ?? response.body) as Record<string, unknown>;
  } catch (err) {
    const failure = err as { message?: string; fault?: { errors?: { message?: string; detail?: string; code?: string }[] } };
    const item = failure.fault?.errors?.[0];
    const text = [item?.detail, item?.message, item?.code].filter(Boolean).join(" ");
    throw new Error(text || failure.message || "QuickBooks request failed");
  }
}

function recordOf(body: Record<string, unknown>, name: string) {
  const record = (body[name] ?? body) as Record<string, unknown>;
  if (!record?.Id) throw new Error(`QuickBooks did not return the ${name.toLowerCase()}.`);
  return record;
}

async function saveDocument(realmId: string, entity: string, record: Record<string, unknown>) {
  const qbId = String(record.Id ?? "");
  if (!qbId) return;
  const meta = record.MetaData as { LastUpdatedTime?: string } | undefined;
  const qbTime = String(meta?.LastUpdatedTime ?? "");
  const existing = await db.select({ qbId: qbDocumentsTable.qbId }).from(qbDocumentsTable).where(and(
    eq(qbDocumentsTable.realmId, realmId),
    eq(qbDocumentsTable.entity, entity),
    eq(qbDocumentsTable.qbId, qbId),
  ));
  if (!existing[0]) {
    await db.insert(qbDocumentsTable).values({ realmId, entity, qbId, lastUpdatedTime: qbTime, payload: record });
    return;
  }
  await db.update(qbDocumentsTable).set({ lastUpdatedTime: qbTime, payload: record, storedAt: new Date() }).where(and(
    eq(qbDocumentsTable.realmId, realmId),
    eq(qbDocumentsTable.entity, entity),
    eq(qbDocumentsTable.qbId, qbId),
  ));
}

async function currentCompany() {
  const token = await getStoredToken();
  if (!token) return null;
  let companyName = token.companyName?.trim() ?? "";
  if (!companyName) {
    const body = await qbRequest(`/companyinfo/${token.realmId}`, "GET");
    const info = (body.CompanyInfo ?? body) as { CompanyName?: string };
    companyName = String(info.CompanyName ?? "").trim();
  }
  return { realmId: token.realmId, companyName };
}

async function customerIdOfInvoice(invoiceId: string) {
  const body = await qbRequest(`/invoice/${invoiceId}`, "GET");
  const invoice = recordOf(body, "Invoice");
  return String((invoice.CustomerRef as { value?: string } | undefined)?.value ?? "");
}

async function paymentForInvoice(realmId: string, memo: string, fix: { paymentId: string; invoiceId: string; customerId: string; amount: number; txnDate: string }) {
  if (fix.paymentId) {
    const paymentBody = await qbRequest(`/payment/${fix.paymentId}`, "GET");
    return recordOf(paymentBody, "Payment");
  }
  if (!fix.invoiceId) throw new Error("This line was matched to an invoice that has no id. Nothing was saved.");
  const customerId = fix.customerId || await customerIdOfInvoice(fix.invoiceId);
  if (!customerId) throw new Error(`Invoice ${fix.invoiceId} has no customer, so a payment cannot be created. Nothing was saved.`);
  if (!Number.isFinite(fix.amount) || fix.amount === 0) throw new Error(`Invoice ${fix.invoiceId} has no amount. Nothing was saved.`);
  const created = await qbRequest("/payment", "POST", {
    CustomerRef: { value: customerId },
    TotalAmt: fix.amount,
    ...(fix.txnDate ? { TxnDate: fix.txnDate } : {}),
    PrivateNote: memo,
    DepositToAccountRef: { value: UNDEPOSITED_FUNDS },
    Line: [{ Amount: fix.amount, LinkedTxn: [{ TxnId: fix.invoiceId, TxnType: "Invoice" }] }],
  });
  const payment = recordOf(created, "Payment");
  await saveDocument(realmId, "Payment", payment);
  return payment;
}

// Posts accepted Invoice and Payment matches: create a UF payment for an invoice if needed, then create the bank deposit and write qb_audit the same way Analysis submit does.
router.post("/banking-feed/submit", async (req, res): Promise<void> => {
  const memo = String(req.body?.memo ?? "").trim();
  const fixes = Array.isArray(req.body?.fixes) ? req.body.fixes as {
    lineId?: unknown
    paymentId?: unknown
    invoiceId?: unknown
    customerId?: unknown
    txnDate?: unknown
    totalAmt?: unknown
    originalAccount?: unknown
    accountName?: unknown
  }[] : null;
  if (!memo || !fixes || fixes.length === 0) {
    res.status(400).json({ error: "Send the memo and at least one accepted proposal." });
    return;
  }
  const token = await getStoredToken();
  if (!token) {
    res.status(401).json({ error: "QuickBooks is not connected" });
    return;
  }
  const company = await currentCompany();
  const prior = await db.select({ paymentId: qbAuditTable.paymentId, depositId: qbAuditTable.depositId }).from(qbAuditTable).where(and(
    eq(qbAuditTable.realmId, token.realmId),
    isNull(qbAuditTable.reversedAt),
  ));
  const already = new Map(prior.map(row => [row.paymentId, row.depositId]));
  const saved: { lineId: number; paymentId: string; invoiceId: string; depositId: string }[] = [];
  const seen = new Set<string>();
  for (const fix of fixes) {
    const lineId = Number(fix.lineId);
    const paymentIdIn = String(fix.paymentId ?? "").trim();
    const invoiceId = String(fix.invoiceId ?? "").trim();
    const key = paymentIdIn || (invoiceId ? `invoice:${invoiceId}` : "");
    if (!Number.isInteger(lineId) || !key || seen.has(key)) continue;
    seen.add(key);
    const [line] = await db.select().from(bankingFeedLinesTable).where(eq(bankingFeedLinesTable.id, lineId));
    if (!line || line.status !== "accepted") {
      res.status(saved.length ? 200 : 400).json({ saved, error: "Submit is only for accepted lines." });
      return;
    }
    if (line.action === "already_on_register" || line.qbEntity === "Deposit" || line.qbEntity === "Purchase") continue;
    if (line.qbEntity === "Bill") {
      res.status(saved.length ? 200 : 400).json({ saved, error: "Bill payment is not posted from Banking Feed yet. Nothing was saved." });
      return;
    }
    if (line.qbEntity !== "Invoice" && line.qbEntity !== "Payment") {
      res.status(saved.length ? 200 : 400).json({ saved, error: `${line.qbEntity || "That match"} cannot be posted from Banking Feed. Nothing was saved.` });
      return;
    }
    const amount = Number(fix.totalAmt ?? line.amount);
    const txnDate = String(fix.txnDate ?? line.txnDate);
    const bankAccount = line.bankAccountId;
    const bankName = String(fix.accountName ?? line.bankAccountName);
    if (!bankAccount || bankAccount === UNDEPOSITED_FUNDS || !txnDate || !Number.isFinite(amount) || amount === 0) {
      res.status(saved.length ? 200 : 400).json({ saved, error: `Line ${lineId} is missing an account, date, or amount.` });
      return;
    }
    try {
      const payment = await paymentForInvoice(token.realmId, memo, {
        paymentId: line.qbEntity === "Payment" ? (paymentIdIn || line.qbId) : paymentIdIn,
        invoiceId: line.qbEntity === "Invoice" ? (invoiceId || line.qbId) : invoiceId,
        customerId: String(fix.customerId ?? ""),
        amount,
        txnDate,
      });
      const paymentId = String(payment.Id ?? "");
      if (!paymentId) throw new Error("QuickBooks did not return a payment id.");
      const existingDeposit = already.get(paymentId);
      if (existingDeposit) {
        saved.push({ lineId, paymentId, invoiceId, depositId: existingDeposit });
        continue;
      }
      const storedAccount = String((payment.DepositToAccountRef as { value?: string } | undefined)?.value ?? "");
      if (storedAccount !== UNDEPOSITED_FUNDS) {
        const moved = await qbRequest("/payment", "POST", {
          Id: paymentId,
          SyncToken: String(payment.SyncToken ?? "0"),
          sparse: true,
          DepositToAccountRef: { value: UNDEPOSITED_FUNDS },
        });
        await saveDocument(token.realmId, "Payment", recordOf(moved, "Payment"));
      }
      const depositResponse = await qbRequest("/deposit", "POST", {
        TxnDate: txnDate,
        PrivateNote: memo,
        DepositToAccountRef: { value: bankAccount, name: bankName },
        Line: [{ Amount: amount, LinkedTxn: [{ TxnId: paymentId, TxnType: "Payment", TxnLineId: "0" }] }],
      });
      const deposit = recordOf(depositResponse, "Deposit");
      await saveDocument(token.realmId, "Deposit", deposit);
      const refreshedBody = await qbRequest(`/payment/${paymentId}`, "GET");
      const refreshedPayment = recordOf(refreshedBody, "Payment");
      await saveDocument(token.realmId, "Payment", refreshedPayment);
      const depositAccount = deposit.DepositToAccountRef as { value?: string; name?: string } | undefined;
      await db.insert(qbAuditTable).values({
        realmId: token.realmId,
        changedAt: new Date(),
        memo,
        paymentId,
        txnDate: String(refreshedPayment.TxnDate ?? txnDate),
        totalAmt: Number(refreshedPayment.TotalAmt ?? amount).toFixed(2),
        originalDepositAccount: String(fix.originalAccount ?? UNDEPOSITED_FUNDS),
        updatedDepositAccount: UNDEPOSITED_FUNDS,
        depositId: String(deposit.Id ?? ""),
        depositToAccountRef: String(depositAccount?.value ?? bankAccount),
        depositToAccountRefName: String(depositAccount?.name ?? bankName),
        lineAmount: Number(amount).toFixed(2),
        linkedTxnId: paymentId,
        linkedTxnType: "Payment",
        companyName: company?.companyName ?? "",
        transactionType: ACCOUNTING_FIXES,
      });
      already.set(paymentId, String(deposit.Id ?? ""));
      await db.update(bankingFeedLinesTable).set({
        reason: `Posted payment ${paymentId} and deposit ${String(deposit.Id ?? "")}.`,
      }).where(eq(bankingFeedLinesTable.id, lineId));
      saved.push({ lineId, paymentId, invoiceId, depositId: String(deposit.Id ?? "") });
    } catch (err) {
      const message = err instanceof QbNotConnectedError ? "QuickBooks is not connected" : err instanceof Error ? err.message : `Line ${lineId} could not be saved.`;
      res.status(saved.length ? 200 : (err instanceof QbNotConnectedError ? 401 : 502)).json({ saved, error: message });
      return;
    }
  }
  res.json({ saved });
});

export default router;
