import { Router, type IRouter } from "express";
import { and, asc, desc, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import { db, outsideDepositTransactionsTable, qbAuditTable, qbDocumentsTable } from "@workspace/db";
import { getAuthorizedClient, getQbApiBase, getStoredToken } from "../lib/qb-client";

const router: IRouter = Router();
const UNDEPOSITED_FUNDS = "4";
const BANK_CHARGES = "8";
const ORIGINAL_DEPOSIT = "DepositOriginal";
const ACCOUNTING_FIXES = "Accounting Fixes";
const BATCH_BUILDER = "Batch Builder";
const BATCH_ACTIONS = new Set(["Create", "Update", "Delete", "Copy"]);

function updatedTime(record: Record<string, unknown>) {
  const meta = record.MetaData as { LastUpdatedTime?: string } | undefined;
  return String(meta?.LastUpdatedTime ?? "");
}

async function qbRequest(path: string, method: "GET" | "POST", body?: unknown, query?: string) {
  const client = await getAuthorizedClient();
  const token = await getStoredToken();
  if (!client || !token) throw new Error("QuickBooks is not connected");
  const url = `${getQbApiBase()}/v3/company/${token.realmId}${path}?minorversion=75${query ? `&${query}` : ""}`;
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

function isMissing(err: unknown) {
  const text = err instanceof Error ? err.message : "";
  return text.includes("610") || /not found/i.test(text);
}

function sameRecord(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => sameRecord(item, right[index]));
  }
  if (left && right && typeof left === "object" && typeof right === "object") {
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      if (!sameRecord(a[key], b[key])) return false;
    }
    return true;
  }
  return left === right;
}

async function saveOriginalDeposit(realmId: string, deposit: Record<string, unknown>) {
  const qbId = String(deposit.Id ?? "");
  if (!qbId) return;
  const existing = await db.select({ qbId: qbDocumentsTable.qbId }).from(qbDocumentsTable).where(and(
    eq(qbDocumentsTable.realmId, realmId),
    eq(qbDocumentsTable.entity, ORIGINAL_DEPOSIT),
    eq(qbDocumentsTable.qbId, qbId),
  ));
  if (existing[0]) return;
  await db.insert(qbDocumentsTable).values({
    realmId,
    entity: ORIGINAL_DEPOSIT,
    qbId,
    lastUpdatedTime: updatedTime(deposit),
    payload: deposit,
  });
}

async function originalDepositLines(realmId: string, depositId: string) {
  const [row] = await db.select({ payload: qbDocumentsTable.payload }).from(qbDocumentsTable).where(and(
    eq(qbDocumentsTable.realmId, realmId),
    eq(qbDocumentsTable.entity, ORIGINAL_DEPOSIT),
    eq(qbDocumentsTable.qbId, depositId),
  ));
  return Array.isArray(row?.payload?.Line) ? row.payload.Line as unknown[] : [];
}

function revenueLine(amount: number) {
  return {
    Amount: amount,
    Description: "VENMO CASHOUT",
    DetailType: "DepositLineDetail",
    DepositLineDetail: { AccountRef: { value: "52" } },
  };
}

function hasPaymentLink(line: unknown) {
  const links = Array.isArray((line as { LinkedTxn?: unknown }).LinkedTxn) ? (line as { LinkedTxn: { TxnType?: string }[] }).LinkedTxn : [];
  return links.some(link => String(link.TxnType ?? "").toLowerCase() === "payment");
}

async function saveDocument(realmId: string, entity: string, record: Record<string, unknown>) {
  const qbId = String(record.Id ?? "");
  const qbTime = updatedTime(record);
  const existing = await db.select({
    payload: qbDocumentsTable.payload,
    lastUpdatedTime: qbDocumentsTable.lastUpdatedTime,
  }).from(qbDocumentsTable).where(and(
    eq(qbDocumentsTable.realmId, realmId),
    eq(qbDocumentsTable.entity, entity),
    eq(qbDocumentsTable.qbId, qbId),
  ));
  const previous = existing[0];
  if (!previous) {
    await db.insert(qbDocumentsTable).values({ realmId, entity, qbId, lastUpdatedTime: qbTime, payload: record });
    return;
  }
  const contentChanged = !sameRecord(previous.payload, record);
  const qbTimeMoved = updatedTime(previous.payload) !== qbTime;
  const lastUpdatedTime = contentChanged && !qbTimeMoved ? new Date().toISOString() : (contentChanged ? qbTime : previous.lastUpdatedTime);
  await db.update(qbDocumentsTable).set({ lastUpdatedTime, payload: record, storedAt: new Date() }).where(and(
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

// Reads saved changes. The range is the date the change was saved, not the QuickBooks transaction date.
router.post("/qb/audit/read", async (req, res): Promise<void> => {
  const start = String(req.body?.startDate ?? "");
  const end = String(req.body?.endDate ?? "");
  const company = String(req.body?.companyName ?? "").trim();
  const transactionType = String(req.body?.transactionType ?? "All");
  if ((start && !/^\d{4}-\d{2}-\d{2}$/.test(start)) || (end && !/^\d{4}-\d{2}-\d{2}$/.test(end))) {
    res.status(400).json({ error: "Dates must be YYYY-MM-DD." });
    return;
  }
  if (transactionType !== "All" && transactionType !== ACCOUNTING_FIXES && transactionType !== BATCH_BUILDER) {
    res.status(400).json({ error: "Transaction type must be Accounting Fixes, Batch Builder, or All." });
    return;
  }
  const current = await currentCompany();
  if (!current) {
    res.status(401).json({ error: "QuickBooks is not connected" });
    return;
  }
  const selectedCompany = company || current.companyName;
  const where = [isNull(qbAuditTable.reversedAt)];
  if (selectedCompany !== "All") where.push(eq(qbAuditTable.companyName, selectedCompany));
  if (transactionType !== "All") where.push(eq(qbAuditTable.transactionType, transactionType));
  if (start) where.push(gte(qbAuditTable.changedAt, new Date(`${start}T00:00:00.000Z`)));
  if (end) where.push(lte(qbAuditTable.changedAt, new Date(`${end}T23:59:59.999Z`)));
  const [records, companyRows] = await Promise.all([
    db.select().from(qbAuditTable).where(and(...where)).orderBy(desc(qbAuditTable.changedAt)),
    db.selectDistinct({ companyName: qbAuditTable.companyName }).from(qbAuditTable).where(isNull(qbAuditTable.reversedAt)).orderBy(asc(qbAuditTable.companyName)),
  ]);
  const companies = [...new Set([current.companyName, ...companyRows.map(row => row.companyName)].filter(Boolean))].sort((a, b) => a.localeCompare(b));
  res.json({ records, companies, companyName: current.companyName });
});

// Records a successful Batch Builder create, copy, delete, or update. QuickBooks was already changed by the caller.
router.post("/qb/audit/batch", async (req, res): Promise<void> => {
  const entries = Array.isArray(req.body?.entries) ? req.body.entries as Record<string, unknown>[] : null;
  if (!entries || entries.length === 0) {
    res.status(400).json({ error: "Send at least one Batch Builder change." });
    return;
  }
  const current = await currentCompany();
  if (!current) {
    res.status(401).json({ error: "QuickBooks is not connected" });
    return;
  }
  const rows = [];
  for (const entry of entries) {
    const action = String(entry.action ?? "");
    const entity = String(entry.entity ?? "").trim();
    const id = String(entry.id ?? "").trim();
    if (!BATCH_ACTIONS.has(action) || !entity || !id) {
      res.status(400).json({ error: "Each Batch Builder change needs an action, entity, and id." });
      return;
    }
    const totalAmt = String(entry.totalAmt ?? "");
    rows.push({
      realmId: current.realmId,
      changedAt: new Date(),
      memo: `${action} ${entity}`,
      paymentId: id,
      txnDate: String(entry.txnDate ?? ""),
      totalAmt,
      originalDepositAccount: String(entry.originalAccount ?? ""),
      updatedDepositAccount: String(entry.updatedAccount ?? ""),
      depositId: entity === "Deposit" ? id : "",
      depositToAccountRef: String(entry.accountRef ?? ""),
      depositToAccountRefName: String(entry.accountName ?? ""),
      lineAmount: totalAmt,
      linkedTxnId: id,
      linkedTxnType: entity,
      companyName: current.companyName,
      transactionType: BATCH_BUILDER,
    });
  }
  await db.insert(qbAuditTable).values(rows);
  res.json({ saved: rows.length });
});

// Moves each payment to Undeposited Funds, creates the bank deposit, and records both in the database.
router.post("/qb/audit/submit", async (req, res): Promise<void> => {
  const memo = String(req.body?.memo ?? "").trim();
  const fixes = Array.isArray(req.body?.fixes) ? req.body.fixes as { paymentId?: unknown; originalAccount?: unknown; accountName?: unknown }[] : null;
  if (!memo || !fixes || fixes.length === 0) {
    res.status(400).json({ error: "Send the memo and at least one proposed payment." });
    return;
  }
  const token = await getStoredToken();
  if (!token) {
    res.status(401).json({ error: "QuickBooks is not connected" });
    return;
  }
  const stored = await db.select({ payload: qbDocumentsTable.payload }).from(qbDocumentsTable).where(and(
    eq(qbDocumentsTable.realmId, token.realmId),
    eq(qbDocumentsTable.entity, "Payment"),
  ));
  const payments = new Map(stored.map(row => [String(row.payload.Id ?? ""), row.payload]));
  const prior = await db.select({ paymentId: qbAuditTable.paymentId, depositId: qbAuditTable.depositId }).from(qbAuditTable).where(and(
    eq(qbAuditTable.realmId, token.realmId),
    isNull(qbAuditTable.reversedAt),
  ));
  const already = new Map(prior.map(row => [row.paymentId, row.depositId]));
  const saved: { paymentId: string; depositId: string }[] = [];
  const seen = new Set<string>();
  for (const fix of fixes) {
    const paymentId = String(fix.paymentId ?? "");
    if (!paymentId || seen.has(paymentId)) continue;
    seen.add(paymentId);
    const existingDeposit = already.get(paymentId);
    if (existingDeposit) {
      saved.push({ paymentId, depositId: existingDeposit });
      continue;
    }
    const payment = payments.get(paymentId);
    if (!payment) {
      res.status(saved.length ? 200 : 404).json({ saved, error: `Payment ${paymentId} is not in the database. Pull invoices again.` });
      return;
    }
    const account = payment.DepositToAccountRef as { value?: string; name?: string } | undefined;
    const storedAccount = String(account?.value ?? "");
    const bankAccount = storedAccount === UNDEPOSITED_FUNDS ? String(fix.originalAccount ?? "") : storedAccount;
    const bankName = String(fix.accountName ?? account?.name ?? "");
    const amount = Number(payment.TotalAmt ?? 0);
    const txnDate = String(payment.TxnDate ?? "");
    if (!bankAccount || bankAccount === UNDEPOSITED_FUNDS || !txnDate || !Number.isFinite(amount) || amount === 0) {
      res.status(saved.length ? 200 : 400).json({ saved, error: `Payment ${paymentId} is missing an account, date, or amount.` });
      return;
    }
    try {
      if (storedAccount !== UNDEPOSITED_FUNDS) {
        const paymentResponse = await qbRequest("/payment", "POST", {
          Id: paymentId,
          SyncToken: String(payment.SyncToken ?? "0"),
          sparse: true,
          DepositToAccountRef: { value: UNDEPOSITED_FUNDS },
        });
        const updatedPayment = (paymentResponse.Payment ?? paymentResponse) as Record<string, unknown>;
        await saveDocument(token.realmId, "Payment", updatedPayment);
      }
      const depositResponse = await qbRequest("/deposit", "POST", {
        TxnDate: txnDate,
        PrivateNote: memo,
        DepositToAccountRef: { value: bankAccount, name: bankName },
        Line: [{ Amount: amount, LinkedTxn: [{ TxnId: paymentId, TxnType: "Payment", TxnLineId: "0" }] }],
      });
      const deposit = (depositResponse.Deposit ?? depositResponse) as Record<string, unknown>;
      await saveDocument(token.realmId, "Deposit", deposit);
      const refreshedBody = await qbRequest(`/payment/${paymentId}`, "GET");
      const refreshedPayment = (refreshedBody.Payment ?? refreshedBody) as Record<string, unknown>;
      if (refreshedPayment.Id) await saveDocument(token.realmId, "Payment", refreshedPayment);
      const depositAccount = deposit.DepositToAccountRef as { value?: string; name?: string } | undefined;
      const company = await currentCompany();
      await db.insert(qbAuditTable).values({
        realmId: token.realmId,
        changedAt: new Date(),
        memo,
        paymentId,
        txnDate,
        totalAmt: amount.toFixed(2),
        originalDepositAccount: bankAccount,
        updatedDepositAccount: UNDEPOSITED_FUNDS,
        depositId: String(deposit.Id ?? ""),
        depositToAccountRef: String(depositAccount?.value ?? bankAccount),
        depositToAccountRefName: String(depositAccount?.name ?? bankName),
        lineAmount: amount.toFixed(2),
        linkedTxnId: paymentId,
        linkedTxnType: "Payment",
        companyName: company?.companyName ?? "",
        transactionType: ACCOUNTING_FIXES,
      });
      saved.push({ paymentId, depositId: String(deposit.Id ?? "") });
    } catch (err) {
      res.status(saved.length ? 200 : 502).json({ saved, error: err instanceof Error ? err.message : `Payment ${paymentId} could not be saved.` });
      return;
    }
  }
  res.json({ saved });
});

function recordOf(body: Record<string, unknown>, name: string) {
  const record = (body[name] ?? body) as Record<string, unknown>;
  if (!record?.Id) throw new Error(`QuickBooks did not return the ${name.toLowerCase()}.`);
  return record;
}

function depositLinksPayment(deposit: Record<string, unknown>, paymentId: string) {
  const lines = Array.isArray(deposit.Line) ? deposit.Line : [];
  return lines.some(line => {
    const links = Array.isArray((line as { LinkedTxn?: unknown }).LinkedTxn) ? (line as { LinkedTxn: { TxnId?: string; TxnType?: string }[] }).LinkedTxn : [];
    return links.some(link => String(link.TxnId ?? "") === paymentId && String(link.TxnType ?? "").toLowerCase() === "payment");
  });
}

function moneyCents(value: unknown) {
  const amount = Number(value ?? Number.NaN);
  return Number.isFinite(amount) ? Math.round(amount * 100) : Number.NaN;
}

function moneyNumber(value: unknown) {
  const amount = Number(String(value ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(amount) ? amount : Number.NaN;
}

async function paymentForInvoice(realmId: string, memo: string, fix: { paymentId: string; invoiceId: string; customerId: string; amount: number; txnDate: string }) {
  if (fix.paymentId) {
    const paymentBody = await qbRequest(`/payment/${fix.paymentId}`, "GET");
    return recordOf(paymentBody, "Payment");
  }
  if (!fix.invoiceId) throw new Error("A deposit line was matched to an invoice that has no id. Nothing was saved.");
  if (!fix.customerId) throw new Error(`Invoice ${fix.invoiceId} has no customer, so a payment cannot be created. Nothing was saved.`);
  if (!Number.isFinite(fix.amount) || fix.amount === 0) throw new Error(`Invoice ${fix.invoiceId} has no amount. Nothing was saved.`);
  const created = await qbRequest("/payment", "POST", {
    CustomerRef: { value: fix.customerId },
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

// Links each undeposited payment (or a payment created for a matched invoice) to the deposit already chosen for it, then stores both records.
// A payment that does not equal its deposit amount needs a stored amount_fee. That fee is a deposit line to the chosen charge account.
router.post("/qb/audit/submit-link", async (req, res): Promise<void> => {
  const memo = String(req.body?.memo ?? "").trim();
  const fixes = Array.isArray(req.body?.fixes) ? req.body.fixes as { paymentId?: unknown; invoiceId?: unknown; customerId?: unknown; txnDate?: unknown; totalAmt?: unknown; depositId?: unknown; accountName?: unknown; feeAmount?: unknown; feeAccountId?: unknown; transactionIds?: unknown }[] : null;
  if (!memo || !fixes || fixes.length === 0) {
    res.status(400).json({ error: "Send the memo and at least one proposed payment." });
    return;
  }
  const token = await getStoredToken();
  if (!token) {
    res.status(401).json({ error: "QuickBooks is not connected" });
    return;
  }
  const prior = await db.select({ paymentId: qbAuditTable.paymentId, depositId: qbAuditTable.depositId }).from(qbAuditTable).where(and(
    eq(qbAuditTable.realmId, token.realmId),
    isNull(qbAuditTable.reversedAt),
  ));
  const already = new Map(prior.map(row => [row.paymentId, row.depositId]));
  const saved: { paymentId: string; invoiceId: string; depositId: string }[] = [];
  const seen = new Set<string>();
  const pending: { paymentId: string; invoiceId: string; customerId: string; amount: number; txnDate: string; depositId: string; accountName: string; feeAccountId: string; transactionIds: string[] }[] = [];
  for (const fix of fixes) {
    const paymentId = String(fix.paymentId ?? "");
    const invoiceId = String(fix.invoiceId ?? "");
    const key = paymentId || (invoiceId ? `invoice:${invoiceId}` : "");
    const depositId = String(fix.depositId ?? "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (!depositId) {
      res.status(400).json({ saved, error: `${paymentId ? `Payment ${paymentId}` : `Invoice ${invoiceId}`} has no deposit to update. Nothing was saved.` });
      return;
    }
    const existingDeposit = paymentId ? already.get(paymentId) : undefined;
    if (existingDeposit) {
      saved.push({ paymentId, invoiceId, depositId: existingDeposit });
      continue;
    }
    pending.push({
      paymentId,
      invoiceId,
      customerId: String(fix.customerId ?? ""),
      amount: moneyNumber(fix.totalAmt),
      txnDate: String(fix.txnDate ?? ""),
      depositId,
      accountName: String(fix.accountName ?? ""),
      feeAccountId: String(fix.feeAccountId ?? ""),
      transactionIds: [...new Set((Array.isArray(fix.transactionIds) ? fix.transactionIds : []).map(id => String(id ?? "").trim()).filter(Boolean))],
    });
  }
  const grouped = new Map<string, typeof pending>();
  for (const fix of pending) grouped.set(fix.depositId, [...(grouped.get(fix.depositId) ?? []), fix]);
  try {
    for (const [depositId, group] of grouped) {
      const prepared: { paymentId: string; invoiceId: string; payment: Record<string, unknown>; amount: number; fee: number; feeAccountId: string }[] = []
      const loaded: { fix: typeof group[number]; payment: Record<string, unknown>; amount: number }[] = []
      for (const fix of group) {
        const payment = await paymentForInvoice(token.realmId, memo, fix);
        const paymentId = String(payment.Id ?? fix.paymentId);
        const amount = Number(payment.TotalAmt ?? fix.amount);
        if (!paymentId) throw new Error(`${fix.paymentId ? `Payment ${fix.paymentId}` : `Invoice ${fix.invoiceId}`} did not return a payment id.`);
        if (!Number.isFinite(amount) || amount === 0) throw new Error(`Payment ${paymentId} has no amount.`);
        loaded.push({ fix: { ...fix, paymentId }, payment, amount });
      }
      const depositBody = await qbRequest(`/deposit/${depositId}`, "GET");
      const deposit = recordOf(depositBody, "Deposit");
      await saveOriginalDeposit(token.realmId, deposit);
      for (const item of loaded) {
        const saved = item.fix.transactionIds.length === 0 ? [] : await db.select({
          amountTotal: outsideDepositTransactionsTable.amountTotal,
          amountFee: outsideDepositTransactionsTable.amountFee,
          amountNet: outsideDepositTransactionsTable.amountNet,
        }).from(outsideDepositTransactionsTable).where(and(
          eq(outsideDepositTransactionsTable.depositId, depositId),
          inArray(outsideDepositTransactionsTable.transactionId, item.fix.transactionIds),
        ));
        if (saved.length === 0) {
          if (moneyCents(item.amount) !== moneyCents(deposit.TotalAmt)) {
            throw new Error(`Payment ${item.fix.paymentId} was proposed for deposit ${depositId}, and no saved line was matched to that payment. Nothing was saved.`);
          }
          prepared.push({ paymentId: item.fix.paymentId, invoiceId: item.fix.invoiceId, payment: item.payment, amount: item.amount, fee: 0, feeAccountId: "" });
          continue;
        }
        if (saved.length !== item.fix.transactionIds.length) {
          throw new Error(`Payment ${item.fix.paymentId} was proposed for deposit ${depositId}, and a matched saved line is not on that deposit. Nothing was saved.`);
        }
        const singleWithoutNet = saved.length === 1 && (saved[0].amountNet == null || saved[0].amountNet === "");
        const depositAmount = singleWithoutNet
          ? Number(deposit.TotalAmt ?? 0)
          : saved.reduce((sum, line) => sum + Number(line.amountNet), 0);
        if (!Number.isFinite(depositAmount)) {
          throw new Error(`Payment ${item.fix.paymentId} is ${item.amount.toFixed(2)}. A saved line has no amount_net. Nothing was saved.`);
        }
        const difference = moneyCents(item.amount) - moneyCents(depositAmount);
        let fee = 0;
        if (difference !== 0) {
          if (saved.some(line => line.amountFee == null || line.amountFee === "")) {
            throw new Error(`Payment ${item.fix.paymentId} is ${item.amount.toFixed(2)} and the deposit lines total ${depositAmount.toFixed(2)}. No amount_fee is stored. Nothing was saved.`);
          }
          fee = Math.abs(saved.reduce((sum, line) => sum + Number(line.amountFee), 0));
          if (moneyCents(fee) !== Math.abs(difference)) {
            throw new Error(`Payment ${item.fix.paymentId} is ${item.amount.toFixed(2)} and the deposit lines total ${depositAmount.toFixed(2)}. The stored amount_fee is ${fee.toFixed(2)}. Nothing was saved.`);
          }
          if (!item.fix.feeAccountId) throw new Error(`Choose the charge account for payment ${item.fix.paymentId}. Nothing was saved.`);
        }
        prepared.push({ paymentId: item.fix.paymentId, invoiceId: item.fix.invoiceId, payment: item.payment, amount: item.amount, fee, feeAccountId: difference === 0 ? "" : (item.fix.feeAccountId || BANK_CHARGES) });
      }
      const bank = deposit.DepositToAccountRef as { value?: string; name?: string } | undefined;
      const lines = prepared.flatMap(item => {
        const linked = { Amount: item.amount, LinkedTxn: [{ TxnId: item.paymentId, TxnType: "Payment", TxnLineId: "0" }] };
        if (!item.fee) return [linked];
        return [linked, {
          Amount: item.amount >= 0 ? -item.fee : item.fee,
          DetailType: "DepositLineDetail",
          Description: "Bank Charges",
          DepositLineDetail: { AccountRef: { value: item.feeAccountId || BANK_CHARGES } },
        }];
      });
      const postedTotal = lines.reduce((sum, line) => sum + Number(line.Amount), 0);
      if (moneyCents(postedTotal) !== moneyCents(deposit.TotalAmt)) {
        throw new Error(`Deposit ${depositId} is ${Number(deposit.TotalAmt ?? 0).toFixed(2)}. The payments and fees total ${postedTotal.toFixed(2)}. Nothing was saved.`);
      }
      for (const item of prepared) {
        const account = item.payment.DepositToAccountRef as { value?: string } | undefined;
        if (String(account?.value ?? "") !== UNDEPOSITED_FUNDS) {
          const moved = await qbRequest("/payment", "POST", {
            Id: item.paymentId,
            SyncToken: String(item.payment.SyncToken ?? "0"),
            sparse: true,
            DepositToAccountRef: { value: UNDEPOSITED_FUNDS },
          });
          item.payment = recordOf(moved, "Payment");
          await saveDocument(token.realmId, "Payment", item.payment);
        }
      }
      const freshBody = await qbRequest(`/deposit/${depositId}`, "GET");
      const fresh = recordOf(freshBody, "Deposit");
      const update: Record<string, unknown> = {
        Id: depositId,
        SyncToken: String(fresh.SyncToken ?? "0"),
        TxnDate: String(fresh.TxnDate ?? prepared[0]?.payment.TxnDate ?? ""),
        PrivateNote: memo,
        DepositToAccountRef: { value: String(bank?.value ?? "") },
        Line: lines,
      };
      if (fresh.CurrencyRef) update.CurrencyRef = fresh.CurrencyRef;
      await qbRequest("/deposit", "POST", update);
      const storedDepositBody = await qbRequest(`/deposit/${depositId}`, "GET");
      const storedDeposit = recordOf(storedDepositBody, "Deposit");
      await saveDocument(token.realmId, "Deposit", storedDeposit);
      const depositAccount = storedDeposit.DepositToAccountRef as { value?: string; name?: string } | undefined;
      const company = await currentCompany();
      for (const item of prepared) {
        const refreshedBody = await qbRequest(`/payment/${item.paymentId}`, "GET");
        const refreshedPayment = recordOf(refreshedBody, "Payment");
        await saveDocument(token.realmId, "Payment", refreshedPayment);
        const source = group.find(fix => fix.paymentId === item.paymentId || (item.invoiceId !== "" && fix.invoiceId === item.invoiceId));
        await db.insert(qbAuditTable).values({
          realmId: token.realmId,
          changedAt: new Date(),
          memo,
          paymentId: item.paymentId,
          txnDate: String(refreshedPayment.TxnDate ?? ""),
          totalAmt: Number(refreshedPayment.TotalAmt ?? 0).toFixed(2),
          originalDepositAccount: UNDEPOSITED_FUNDS,
          updatedDepositAccount: UNDEPOSITED_FUNDS,
          depositId,
          depositToAccountRef: String(depositAccount?.value ?? ""),
          depositToAccountRefName: String(depositAccount?.name ?? source?.accountName ?? ""),
          lineAmount: Number(refreshedPayment.TotalAmt ?? 0).toFixed(2),
          linkedTxnId: item.paymentId,
          linkedTxnType: "Payment",
          companyName: company?.companyName ?? "",
          transactionType: ACCOUNTING_FIXES,
        });
        saved.push({ paymentId: item.paymentId, invoiceId: item.invoiceId, depositId });
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "The proposed deposit could not be linked.";
    const status = saved.length > 0 ? 200 : /Nothing was saved|charge account/.test(message) ? 400 : 502;
    res.status(status).json({ saved, error: message });
    return;
  }
  res.json({ saved });
});

async function removeDocument(realmId: string, entity: string, qbId: string) {
  await db.delete(qbDocumentsTable).where(and(
    eq(qbDocumentsTable.realmId, realmId),
    eq(qbDocumentsTable.entity, entity),
    eq(qbDocumentsTable.qbId, qbId),
  ));
}

function lineLinksPayment(line: unknown, paymentId: string) {
  const links = Array.isArray((line as { LinkedTxn?: unknown }).LinkedTxn) ? (line as { LinkedTxn: { TxnId?: string; TxnType?: string }[] }).LinkedTxn : [];
  return links.some(link => String(link.TxnId ?? "") === paymentId && String(link.TxnType ?? "").toLowerCase() === "payment");
}

function addedFeeLine(line: unknown) {
  const detail = (line as { DepositLineDetail?: { AccountRef?: { value?: string } }; Description?: string; Amount?: number }).DepositLineDetail;
  const description = String((line as { Description?: string }).Description ?? "");
  const amount = Number((line as { Amount?: number }).Amount ?? 0);
  return description === "Bank Charges" && String(detail?.AccountRef?.value ?? "") === BANK_CHARGES && amount < 0;
}

// Removes the payment link and the fee line from a deposit that already existed. The deposit stays in place.
async function restoreLinkedDeposit(realmId: string, depositId: string, paymentId: string, memo: string) {
  const depositBody = await qbRequest(`/deposit/${depositId}`, "GET");
  const deposit = (depositBody.Deposit ?? depositBody) as Record<string, unknown>;
  if (!deposit.Id) throw new Error(`Deposit ${depositId} was not found.`);
  const lines = Array.isArray(deposit.Line) ? deposit.Line : [];
  const kept = lines.filter(line => !lineLinksPayment(line, paymentId) && !addedFeeLine(line));
  const total = Number(deposit.TotalAmt ?? 0);
  const keptTotal = kept.reduce((sum, line) => sum + Number((line as { Amount?: number }).Amount ?? 0), 0);
  let nextLines = kept;
  if (moneyCents(keptTotal) !== moneyCents(total)) {
    const original = await originalDepositLines(realmId, depositId);
    if (original.length > 0 && !kept.some(hasPaymentLink)) nextLines = original;
    else if (!kept.some(hasPaymentLink)) nextLines = [revenueLine(total)];
    else nextLines = [...kept, revenueLine(total - keptTotal)];
  }
  const update: Record<string, unknown> = {
    Id: depositId,
    SyncToken: String(deposit.SyncToken ?? "0"),
    TxnDate: String(deposit.TxnDate ?? ""),
    PrivateNote: String(deposit.PrivateNote ?? "") === memo ? "" : String(deposit.PrivateNote ?? ""),
    DepositToAccountRef: { value: String((deposit.DepositToAccountRef as { value?: string } | undefined)?.value ?? "") },
    Line: nextLines,
  };
  if (deposit.CurrencyRef) update.CurrencyRef = deposit.CurrencyRef;
  await qbRequest("/deposit", "POST", update);
  const storedBody = await qbRequest(`/deposit/${depositId}`, "GET");
  const stored = (storedBody.Deposit ?? storedBody) as Record<string, unknown>;
  if (stored.Id) await saveDocument(realmId, "Deposit", stored);
}

// Deletes the deposit created by a saved fix and puts the payment back on its original bank account.
router.post("/qb/audit/reverse", async (req, res): Promise<void> => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((id: unknown) => Number(id)).filter((id: number) => Number.isInteger(id)) : null;
  if (!ids || ids.length === 0) {
    res.status(400).json({ error: "Select at least one saved change." });
    return;
  }
  const token = await getStoredToken();
  if (!token) {
    res.status(401).json({ error: "QuickBooks is not connected" });
    return;
  }
  const rows = await db.select().from(qbAuditTable).where(and(
    eq(qbAuditTable.realmId, token.realmId),
    isNull(qbAuditTable.reversedAt),
    inArray(qbAuditTable.id, ids),
  ));
  const byId = new Map(rows.map(row => [row.id, row]));
  const reversed: number[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row || !row.originalDepositAccount) continue;
    if (row.transactionType === BATCH_BUILDER) {
      res.status(reversed.length ? 200 : 400).json({ reversed, error: `Change ${id} came from Batch Builder, so Reverse will not undo it.` });
      return;
    }
    if (row.originalDepositAccount === row.updatedDepositAccount) {
      try {
        await restoreLinkedDeposit(token.realmId, row.depositId, row.paymentId, row.memo);
        const paymentBody = await qbRequest(`/payment/${row.paymentId}`, "GET");
        const payment = (paymentBody.Payment ?? paymentBody) as Record<string, unknown>;
        if (payment.Id) await saveDocument(token.realmId, "Payment", payment);
        await db.update(qbAuditTable).set({ reversedAt: new Date() }).where(eq(qbAuditTable.id, row.id));
        reversed.push(row.id);
      } catch (err) {
        res.status(reversed.length ? 200 : 502).json({ reversed, error: err instanceof Error ? err.message : `Change ${id} could not be reversed.` });
        return;
      }
      continue;
    }
    try {
      if (row.depositId) {
        try {
          const depositBody = await qbRequest(`/deposit/${row.depositId}`, "GET");
          const deposit = (depositBody.Deposit ?? depositBody) as Record<string, unknown>;
          if (deposit.Id) {
            await qbRequest("/deposit", "POST", { Id: String(deposit.Id), SyncToken: String(deposit.SyncToken ?? "0") }, "operation=delete");
          }
        } catch (err) {
          if (!isMissing(err)) throw err;
        }
        await removeDocument(token.realmId, "Deposit", row.depositId);
      }
      const paymentBody = await qbRequest(`/payment/${row.paymentId}`, "GET");
      const payment = (paymentBody.Payment ?? paymentBody) as Record<string, unknown>;
      const paymentResponse = await qbRequest("/payment", "POST", {
        Id: row.paymentId,
        SyncToken: String(payment.SyncToken ?? "0"),
        sparse: true,
        DepositToAccountRef: { value: row.originalDepositAccount },
      });
      const updatedPayment = (paymentResponse.Payment ?? paymentResponse) as Record<string, unknown>;
      await saveDocument(token.realmId, "Payment", updatedPayment);
      await db.update(qbAuditTable).set({ reversedAt: new Date() }).where(eq(qbAuditTable.id, row.id));
      reversed.push(row.id);
    } catch (err) {
      res.status(reversed.length ? 200 : 502).json({ reversed, error: err instanceof Error ? err.message : `Change ${id} could not be reversed.` });
      return;
    }
  }
  if (reversed.length === 0) {
    res.status(404).json({ reversed, error: "Those changes are not in the audit register." });
    return;
  }
  res.json({ reversed });
});

export default router;
