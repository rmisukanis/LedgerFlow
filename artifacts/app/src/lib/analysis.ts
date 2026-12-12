import type { ReviewRow } from "@/lib/invoice-chain"
import { formatCurrency } from "@/lib/utils"

// Account 4 is Undeposited Funds. A payment to any other account skipped that account and was coded straight to a bank.
const UNDEPOSITED_FUNDS = "4"

export type AnalysisStep = 1 | 2 | 3

export const STEP_ONE_NAME = "Step One"
export const STEP_ONE_DETAIL = "Invoices that have payments but are coded directly to deposits"
export const STEP_TWO_NAME = "Step Two"
export const STEP_TWO_DETAIL = "Undeposited funds without a connected deposit"
export const STEP_THREE_NAME = "Step Three"
export const STEP_THREE_DETAIL = "Connected outside deposits without payment / invoice"

export const BANK_CHARGES_ACCOUNT = "8"

export interface ProposedFix {
  paymentId: string
  invoiceId: string
  customerId: string
  txnDate: string
  totalAmt: string
  originalAccount: string
  proposedAccount: string
  depositToAccountRef: string
  depositToAccountRefName: string
  lineAmount: string
  linkedTxnId: string
  linkedTxnType: string
  depositId: string
  depositTotal: string
  transactionIds: string[]
  feeAmount: string
  feeError: string
}

export interface UndepositedPayment {
  paymentId: string
  invoiceId: string
  txnDate: string
  total: number
  customerId: string
  customerName: string
  depositAccount: string
}

export interface UnlinkedDeposit {
  id: string
  txnDate: string
  total: number
  accountId: string
  accountName: string
  customerIds: string[]
  customerNames: string[]
  lineAmounts: number[]
  lineAmount: string
}

export interface DepositSuggestion {
  deposit: UnlinkedDeposit
  payment: UndepositedPayment | null
  reason: string
  likelihood: number | null
}

export function stepOne(rows: ReviewRow[]) {
  return rows.filter(row => row.paymentId && row.depositAccount !== "" && row.depositAccount !== UNDEPOSITED_FUNDS)
}

export function defaultFixMemo(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, "0")
  return `Updating direct payment to bank account without deposit ${month}/${now.getFullYear()}`
}

export function stepTwoMemo(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, "0")
  return `Connecting undeposited funds to bank deposits without a payment ${month}/${now.getFullYear()}`
}

export function stepThreeMemo(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, "0")
  return `Connecting outside deposits to invoices without a payment ${month}/${now.getFullYear()}`
}

function money(value: string) {
  const amount = Number(value.replace(/[^0-9.-]/g, ""))
  return Number.isFinite(amount) ? Math.round(amount * 100) / 100 : Number.NaN
}

function amountKey(date: string, total: number) {
  return `${date}|${total.toFixed(2)}`
}

function isUndepositedWithoutDeposit(row: ReviewRow) {
  const link = row.paymentLinkType.replace(/\s/g, "").toLowerCase()
  return Boolean(row.paymentId) && row.depositAccount === UNDEPOSITED_FUNDS && !row.depositId && link !== "deposit" && link !== "creditmemo"
}

export function undepositedPayments(rows: ReviewRow[]): UndepositedPayment[] {
  const seen = new Set<string>()
  const payments: UndepositedPayment[] = []
  for (const row of rows) {
    if (!isUndepositedWithoutDeposit(row) || seen.has(row.paymentId)) continue
    seen.add(row.paymentId)
    payments.push({ paymentId: row.paymentId, invoiceId: row.id, txnDate: row.paymentTxnDate, total: money(row.paymentTotal), customerId: row.customerId, customerName: row.customerName, depositAccount: row.depositAccount })
  }
  return payments
}

function linkedTypes(value: unknown) {
  const list = Array.isArray(value) ? value : []
  return list.map(item => String((item as { TxnType?: string }).TxnType ?? "").toLowerCase())
}

function customersOf(deposit: Record<string, unknown>) {
  const ids = new Map<string, string>()
  for (const line of Array.isArray(deposit.Line) ? deposit.Line : []) {
    const detail = (line as { DepositLineDetail?: { Entity?: { value?: string; name?: string; type?: string; Type?: string; Name?: string; EntityRef?: { value?: string; name?: string } } } }).DepositLineDetail
    const entity = detail?.Entity
    const type = String(entity?.type ?? entity?.Type ?? "customer").toLowerCase()
    const id = String(entity?.EntityRef?.value ?? entity?.value ?? "")
    const name = String(entity?.name ?? entity?.Name ?? entity?.EntityRef?.name ?? "")
    if (id && type === "customer" && !ids.has(id)) ids.set(id, name)
  }
  return { customerIds: [...ids.keys()], customerNames: [...new Set([...ids.values()].filter(Boolean))] }
}

export function unlinkedDeposits(deposits: Record<string, unknown>[]): UnlinkedDeposit[] {
  return deposits.flatMap(deposit => {
    const lines = Array.isArray(deposit.Line) ? deposit.Line : []
    const linked = [
      ...linkedTypes(deposit.LinkedTxn),
      ...lines.flatMap(line => linkedTypes((line as { LinkedTxn?: unknown }).LinkedTxn)),
    ]
    if (linked.includes("payment")) return []
    const total = Math.round(Number(deposit.TotalAmt ?? 0) * 100) / 100
    const account = deposit.DepositToAccountRef as { value?: string; name?: string } | undefined
    const lineAmounts = lines
      .map(line => Math.round(Number((line as { Amount?: number }).Amount ?? Number.NaN) * 100) / 100)
      .filter(amount => !Number.isNaN(amount))
    return [{
      id: String(deposit.Id ?? ""),
      txnDate: String(deposit.TxnDate ?? ""),
      total,
      accountId: String(account?.value ?? ""),
      accountName: String(account?.name ?? ""),
      ...customersOf(deposit),
      lineAmounts,
      lineAmount: formatCurrency(total),
    }]
  }).filter(deposit => deposit.id)
}

interface ScoredPair {
  payment: UndepositedPayment
  deposit: UnlinkedDeposit
  reason: string
  likelihood: number
}

function explainPair(payment: UndepositedPayment, deposit: UnlinkedDeposit, unique: boolean): Pick<ScoredPair, "reason" | "likelihood"> {
  const likelihood = unique ? 85 : 70
  const listed = deposit.customerNames.length === 1 ? deposit.customerNames[0] : payment.customerName
  const onLine = listed ? ` ${listed} was listed on the deposit line.` : ""
  const reason = `Same date and amount.${onLine}`
  return { reason, likelihood }
}

function scoredPairs(payments: UndepositedPayment[], deposits: UnlinkedDeposit[]) {
  const pairs: ScoredPair[] = []
  const byKey = <T extends { txnDate: string; total: number }>(items: T[]) => {
    const groups = new Map<string, T[]>()
    for (const item of items) {
      if (!item.txnDate || Number.isNaN(item.total)) continue
      const key = amountKey(item.txnDate, item.total)
      groups.set(key, [...(groups.get(key) ?? []), item])
    }
    return groups
  }
  const paymentGroups = byKey(payments)
  const depositGroups = byKey(deposits)
  for (const [key, pay] of paymentGroups) {
    const dep = depositGroups.get(key)
    if (!dep) continue
    if (pay.length === 1 && dep.length === 1) {
      pairs.push({ payment: pay[0], deposit: dep[0], ...explainPair(pay[0], dep[0], true) })
      continue
    }
    const used = new Set<string>()
    for (const payment of pay) {
      const hits = dep.filter(deposit => !used.has(deposit.id) && payment.customerId && deposit.customerIds.includes(payment.customerId))
      if (hits.length !== 1) continue
      pairs.push({ payment, deposit: hits[0], ...explainPair(payment, hits[0], false) })
      used.add(hits[0].id)
    }
  }
  return pairs
}

// A date and amount that belongs to one payment and one deposit is the match. When several share that pair, the deposit's customer has to pick out one payment.
export function matchUndepositedFunds(payments: UndepositedPayment[], deposits: UnlinkedDeposit[]) {
  const matches = new Map<string, UnlinkedDeposit>()
  for (const pair of scoredPairs(payments, deposits)) matches.set(pair.payment.paymentId, pair.deposit)
  return matches
}

export function depositSuggestions(payments: UndepositedPayment[], deposits: UnlinkedDeposit[]): DepositSuggestion[] {
  const byDeposit = new Map(scoredPairs(payments, deposits).map(pair => [pair.deposit.id, pair]))
  return deposits.map(deposit => {
    const pair = byDeposit.get(deposit.id)
    if (!pair) return { deposit, payment: null, reason: "No payment has this date and total.", likelihood: null }
    return { deposit, payment: pair.payment, reason: pair.reason, likelihood: pair.likelihood }
  })
}

export interface OutsideDepositLine {
  depositId: string
  transactionId: string
  date: string
  amountTotal: number
  amountFee: number | null
  amountNet: number | null
}

export interface DepositLineSuggestion {
  deposit: UnlinkedDeposit
  outside: OutsideDepositLine | null
  payment: UndepositedPayment | null
  reason: string
  likelihood: number | null
}

interface AwaitingPayment extends UndepositedPayment {
  docNumber: string
  invoiceDate: string
  invoiceTotal: number
  invoiceLineAmounts: number[]
}

export interface OutsideInvoiceSuggestion {
  deposit: UnlinkedDeposit
  outside: OutsideDepositLine
  invoice: AwaitingPayment | null
  reason: string
  likelihood: number | null
}

const INVOICE_MATCH_DAYS = 7

function claimKey(payment: Pick<AwaitingPayment, "paymentId" | "invoiceId">) {
  return payment.paymentId || `invoice:${payment.invoiceId}`
}

function withinDays(left: string, right: string, days: number) {
  const start = dayOf(left)
  const end = dayOf(right)
  if (!start || !end) return false
  return Math.abs(Date.parse(`${start}T00:00:00Z`) - Date.parse(`${end}T00:00:00Z`)) / 86400000 <= days
}

function amountBag(values: number[]) {
  return values.map(value => Math.round(Math.abs(value) * 100)).sort((left, right) => left - right).join(",")
}

function dayOf(value: string) {
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10)
  const match = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (!match) return ""
  return `${match[3]}-${match[1].padStart(2, "0")}-${match[2].padStart(2, "0")}`
}

function sameMoney(left: number, right: number) {
  return !Number.isNaN(left) && !Number.isNaN(right) && Math.round(Math.abs(left) * 100) === Math.round(Math.abs(right) * 100)
}

export function analysisRowKey(row: Pick<ReviewRow, "paymentId" | "id"> | Pick<UndepositedPayment, "paymentId" | "invoiceId">) {
  if ("invoiceId" in row) return row.paymentId || row.invoiceId
  return row.paymentId || row.id
}

export function invoicePaymentsAwaitingDeposit(rows: ReviewRow[]): AwaitingPayment[] {
  const seen = new Set<string>()
  const payments: AwaitingPayment[] = []
  const add = (row: ReviewRow) => {
    const link = row.paymentLinkType.replace(/\s/g, "").toLowerCase()
    if (!row.id || row.depositId || link === "creditmemo") return
    const key = analysisRowKey(row)
    if (!key || seen.has(key) || seen.has(`invoice:${row.id}`)) return
    seen.add(key)
    seen.add(`invoice:${row.id}`)
    const paymentTotal = money(row.paymentTotal)
    payments.push({
      paymentId: row.paymentId,
      invoiceId: row.id,
      docNumber: row.docNumber,
      txnDate: row.paymentTxnDate || row.txnDate,
      invoiceDate: row.txnDate,
      total: Number.isNaN(paymentTotal) ? money(row.total) : paymentTotal,
      customerId: row.customerId,
      customerName: row.customerName,
      depositAccount: row.depositAccount,
      invoiceTotal: money(row.total),
      invoiceLineAmounts: row.invoiceLineAmounts,
    })
  }
  for (const row of rows) if (row.paymentId) add(row)
  for (const row of rows) if (!row.paymentId) add(row)
  return payments
}

function sameDayAs(lineDate: string, payment: AwaitingPayment) {
  const day = dayOf(lineDate)
  if (!day) return false
  return [payment.txnDate, payment.invoiceDate].some(date => dayOf(date) === day)
}

function nearInvoice(lineDate: string, payment: AwaitingPayment) {
  const day = dayOf(lineDate)
  if (!day) return true
  const dates = [payment.txnDate, payment.invoiceDate].map(dayOf).filter(Boolean)
  if (dates.length === 0) return true
  return dates.some(date => withinDays(date, day, INVOICE_MATCH_DAYS))
}

export function depositLineSuggestions(deposits: UnlinkedDeposit[], lines: OutsideDepositLine[], payments: UndepositedPayment[], awaiting: AwaitingPayment[]): DepositLineSuggestion[] {
  const whole = new Map(depositSuggestions(payments, deposits).map(item => [item.deposit.id, item]))
  const byDeposit = new Map<string, OutsideDepositLine[]>()
  for (const line of lines) byDeposit.set(line.depositId, [...(byDeposit.get(line.depositId) ?? []), line])
  const used = new Set<string>()
  const claim = (line: OutsideDepositLine) => {
    const amount = line.amountTotal
    const hits = awaiting.filter(payment => !used.has(claimKey(payment)) && (sameMoney(amount, payment.total) || sameMoney(amount, payment.invoiceTotal)) && nearInvoice(line.date, payment))
    const sameDay = hits.filter(payment => sameDayAs(line.date, payment))
    const pool = sameDay.length > 0 ? sameDay : hits
    const paymentHits = pool.filter(payment => payment.paymentId && sameMoney(amount, payment.total))
    const chosen = (paymentHits.length > 0 ? paymentHits : pool)[0]
    if (!chosen || (pool.length > 1 && sameDay.length !== 1 && hits.length !== 1)) {
      return { payment: null, reason: "No invoice has this amount_total within 7 days.", likelihood: null }
    }
    used.add(claimKey(chosen))
    const onPayment = Boolean(chosen.paymentId) && sameMoney(amount, chosen.total)
    const dated = sameDayAs(line.date, chosen)
    return {
      payment: chosen,
      reason: onPayment
        ? dated ? "amount_total matches the payment on the same date." : "amount_total matches the payment within 7 days."
        : dated ? "amount_total matches the invoice on the same date." : "amount_total matches the invoice within 7 days.",
      likelihood: hits.length === 1 ? 85 : 70,
    }
  }
  return deposits.flatMap((deposit): DepositLineSuggestion[] => {
    const matched = byDeposit.get(deposit.id) ?? []
    if (matched.length === 0) {
      const suggestion = whole.get(deposit.id)
      return [{ deposit, outside: null, payment: suggestion?.payment ?? null, reason: suggestion?.reason ?? "No payment has this date and total.", likelihood: suggestion?.likelihood ?? null }]
    }
    const rows = matched.map(outside => ({ deposit, outside, ...claim(outside) }))
    const open = rows.filter(row => row.outside && !row.payment)
    if (open.length < 2) return rows
    const amounts = open.map(row => row.outside?.amountTotal ?? Number.NaN)
    const sum = Math.round(amounts.reduce((total, amount) => total + amount, 0) * 100) / 100
    const lineDate = open[0]?.outside?.date ?? ""
    const hits = awaiting.filter(payment => !used.has(claimKey(payment)) && (sameMoney(sum, payment.total) || sameMoney(sum, payment.invoiceTotal)) && amountBag(payment.invoiceLineAmounts) === amountBag(amounts) && nearInvoice(lineDate, payment))
    if (hits.length !== 1) return rows
    const chosen = hits[0]
    used.add(claimKey(chosen))
    const grouped = {
      payment: chosen,
      reason: chosen.paymentId
        ? "These lines total the payment, and each amount matches an invoice line."
        : "These lines total the invoice, and each amount matches an invoice line.",
      likelihood: 85,
    }
    return rows.map(row => row.payment ? row : { ...row, ...grouped })
  })
}

export function undepositedAwaiting(rows: ReviewRow[]): AwaitingPayment[] {
  return invoicePaymentsAwaitingDeposit(rows).filter(item => Boolean(item.paymentId) && item.depositAccount === UNDEPOSITED_FUNDS)
}

export function invoicesForOutsideDeposits(rows: ReviewRow[]): AwaitingPayment[] {
  return invoicePaymentsAwaitingDeposit(rows).filter(item => !item.paymentId || item.depositAccount === UNDEPOSITED_FUNDS || item.depositAccount === "")
}

function customersForDeposit(deposit: UnlinkedDeposit, presented: string[]) {
  if (deposit.customerIds.length > 0 && presented.length > 0) return deposit.customerIds.filter(id => presented.includes(id))
  if (deposit.customerIds.length > 0) return deposit.customerIds
  return presented
}

export function outsideInvoiceSuggestions(deposits: UnlinkedDeposit[], lines: OutsideDepositLine[], invoices: AwaitingPayment[], presentedCustomerIds: string[] = []): OutsideInvoiceSuggestion[] {
  const byDeposit = new Map<string, OutsideDepositLine[]>()
  for (const line of lines) byDeposit.set(line.depositId, [...(byDeposit.get(line.depositId) ?? []), line])
  const used = new Set<string>()
  return deposits.flatMap((deposit): OutsideInvoiceSuggestion[] => {
    const matched = byDeposit.get(deposit.id) ?? []
    if (matched.length === 0) return []
    const customers = customersForDeposit(deposit, presentedCustomerIds)
    const pool = invoices.filter(invoice => customers.length === 0 || customers.includes(invoice.customerId))
    const dateOk = (lineDate: string, invoice: AwaitingPayment) => !invoice.paymentId || nearInvoice(lineDate, invoice)
    const claim = (line: OutsideDepositLine) => {
      const amount = line.amountTotal
      const hits = pool.filter(invoice => !used.has(claimKey(invoice)) && (sameMoney(amount, invoice.invoiceTotal) || sameMoney(amount, invoice.total)) && dateOk(line.date, invoice))
      const unpaid = hits.filter(invoice => !invoice.paymentId)
      const sameDay = hits.filter(invoice => invoice.paymentId && sameDayAs(line.date, invoice))
      const chosenPool = unpaid.length > 0 ? unpaid : sameDay.length > 0 ? sameDay : hits
      const chosen = chosenPool[0]
      if (!chosen || (chosenPool.length > 1 && unpaid.length !== 1 && sameDay.length !== 1 && hits.length !== 1)) {
        return { invoice: null, reason: "No invoice has this amount_total.", likelihood: null }
      }
      used.add(claimKey(chosen))
      const reason = !chosen.paymentId
        ? "amount_total matches the invoice."
        : sameDayAs(line.date, chosen)
          ? "amount_total matches the invoice on the same date."
          : "amount_total matches the invoice within 7 days."
      return { invoice: chosen, reason, likelihood: hits.length === 1 ? 85 : 70 }
    }
    const claimed = matched.map(outside => ({ deposit, outside, ...claim(outside) }))
    const open = claimed.filter(row => !row.invoice)
    if (open.length < 2) return claimed
    const amounts = open.map(row => row.outside.amountTotal)
    const sum = Math.round(amounts.reduce((total, amount) => total + amount, 0) * 100) / 100
    const lineDate = open[0]?.outside.date ?? ""
    const hits = pool.filter(invoice => !used.has(claimKey(invoice)) && (sameMoney(sum, invoice.invoiceTotal) || sameMoney(sum, invoice.total)) && amountBag(invoice.invoiceLineAmounts) === amountBag(amounts) && (!invoice.paymentId || nearInvoice(lineDate, invoice)))
    if (hits.length !== 1) return claimed
    const chosen = hits[0]
    used.add(claimKey(chosen))
    const grouped = {
      invoice: chosen,
      reason: "These lines total the invoice, and each amount matches an invoice line.",
      likelihood: 85,
    }
    return claimed.map(row => row.invoice ? row : { ...row, ...grouped })
  })
}

export function toDepositLineSuggestions(items: OutsideInvoiceSuggestion[]): DepositLineSuggestion[] {
  return items.map(item => ({
    deposit: item.deposit,
    outside: item.outside,
    payment: item.invoice,
    reason: item.reason,
    likelihood: item.likelihood,
  }))
}

export function stepTwoRows(rows: ReviewRow[], matches: Map<string, UnlinkedDeposit>) {
  const wanted = new Set(undepositedPayments(rows).map(payment => payment.paymentId))
  return rows.filter(row => wanted.has(row.paymentId)).map(row => {
    const deposit = matches.get(row.paymentId)
    if (!deposit) return row
    return {
      ...row,
      depositId: deposit.id,
      depositTxnDate: deposit.txnDate,
      depositTotal: formatCurrency(deposit.total),
      depositToAccountRefValue: deposit.accountId,
      depositToAccountRefName: deposit.accountName,
      depositLineAmount: deposit.lineAmount,
      depositLineLinkedTxnId: row.paymentId,
      depositLineLinkedTxnType: "Payment",
    }
  })
}

export function proposeUndepositedMatches(rows: ReviewRow[], matches: Map<string, UnlinkedDeposit>): ProposedFix[] {
  const seen = new Set<string>()
  const fixes: ProposedFix[] = []
  for (const row of stepTwoRows(rows, matches)) {
    const deposit = matches.get(row.paymentId)
    if (!deposit || seen.has(row.paymentId)) continue
    seen.add(row.paymentId)
    fixes.push({
      paymentId: row.paymentId,
      invoiceId: row.id,
      customerId: row.customerId,
      txnDate: row.paymentTxnDate,
      totalAmt: row.paymentTotal,
      originalAccount: row.depositAccount,
      proposedAccount: UNDEPOSITED_FUNDS,
      depositToAccountRef: deposit.accountId,
      depositToAccountRefName: deposit.accountName,
      lineAmount: deposit.lineAmount,
      linkedTxnId: row.paymentId,
      linkedTxnType: "Payment",
      depositId: deposit.id,
      depositTotal: formatCurrency(deposit.total),
      transactionIds: [],
      feeAmount: "",
      feeError: "",
    })
  }
  return fixes
}

function cents(value: number) {
  return Math.round(value * 100)
}

function parsedMoney(value: string) {
  const text = String(value ?? "").replace(/[^0-9.-]/g, "")
  if (!text || text === "-" || text === "." || text === "-.") return Number.NaN
  const amount = Number(text)
  return Number.isFinite(amount) ? amount : Number.NaN
}

function feeForLines(label: string, depositId: string, payment: number, saved: OutsideDepositLine[], depositTotal: number) {
  const who = label.startsWith("invoice ") ? label : `Payment ${label}`
  if (saved.length === 0) {
    if (cents(payment) === cents(depositTotal)) return { feeAmount: "", feeError: "" }
    return { feeAmount: "", feeError: `${who} was proposed for deposit ${depositId}, and no saved line was matched. This proposal cannot be submitted.` }
  }
  const singleWithoutNet = saved.length === 1 && saved[0].amountNet == null
  const portion = singleWithoutNet ? depositTotal : saved.reduce((sum, line) => sum + (line.amountNet ?? Number.NaN), 0)
  if (!Number.isFinite(portion)) {
    return { feeAmount: "", feeError: `${who} is ${formatCurrency(payment)}. A saved line has no amount_net, so this proposal cannot be submitted.` }
  }
  const fee = saved.reduce((sum, line) => sum + (line.amountFee ?? 0), 0)
  const missingFee = saved.some(line => line.amountFee == null)
  const difference = cents(payment) - cents(portion)
  if (difference === 0) return { feeAmount: "", feeError: "" }
  if (missingFee) {
    return { feeAmount: "", feeError: `${who} is ${formatCurrency(payment)} and the deposit lines total ${formatCurrency(portion)}. No amount_fee is stored, so this proposal cannot be submitted.` }
  }
  if (cents(fee) !== Math.abs(difference)) {
    return { feeAmount: "", feeError: `${who} is ${formatCurrency(payment)} and the deposit lines total ${formatCurrency(portion)}. The stored amount_fee is ${formatCurrency(fee)}, so this proposal cannot be submitted.` }
  }
  return { feeAmount: formatCurrency(fee), feeError: "" }
}

function suggestionMatchesChoice(suggestion: DepositLineSuggestion, choice: { paymentId: string; invoiceId: string; depositId: string }) {
  if (!suggestion.outside || suggestion.deposit.id !== choice.depositId || !suggestion.payment) return false
  if (choice.paymentId) return suggestion.payment.paymentId === choice.paymentId
  return Boolean(choice.invoiceId) && suggestion.payment.invoiceId === choice.invoiceId
}

function matchedInvoiceGross(suggestion: DepositLineSuggestion) {
  const invoice = suggestion.payment as (UndepositedPayment & { invoiceTotal?: number }) | null
  if (!invoice || invoice.paymentId) return Number.NaN
  return typeof invoice.invoiceTotal === "number" ? invoice.invoiceTotal : Number.NaN
}

// Links each chosen deposit to its payment, or directly to an invoice when no payment exists. An invoice match uses the invoice gross, which is the saved deposit gross, and keeps amount_fee on the deposit.
export function proposeChosenDeposits(rows: ReviewRow[], choices: { paymentId: string; invoiceId: string; depositId: string }[], deposits: UnlinkedDeposit[], suggestions: DepositLineSuggestion[]): ProposedFix[] {
  const byPayment = new Map<string, ReviewRow>()
  const byInvoice = new Map<string, ReviewRow>()
  for (const row of rows) {
    if (row.paymentId && !byPayment.has(row.paymentId)) byPayment.set(row.paymentId, row)
    if (row.id && !byInvoice.has(row.id)) byInvoice.set(row.id, row)
  }
  const byDeposit = new Map(deposits.map(deposit => [deposit.id, deposit]))
  const fixes: ProposedFix[] = []
  for (const choice of choices) {
    const row = (choice.paymentId ? byPayment.get(choice.paymentId) : undefined) ?? (choice.invoiceId ? byInvoice.get(choice.invoiceId) : undefined)
    const deposit = byDeposit.get(choice.depositId)
    if (!row || !deposit) continue
    const matched = suggestions.filter(suggestion => suggestionMatchesChoice(suggestion, choice))
    const saved = matched.flatMap(suggestion => suggestion.outside ? [suggestion.outside] : [])
    let feeAmount = ""
    let feeError = ""
    let totalAmt = row.paymentId && row.paymentTotal ? row.paymentTotal : row.total
    if (!row.paymentId) {
      // The invoice and deposit are already paired. Use that invoice gross and the saved fee and net. Do not read the empty payment as $0 or compare the fee to a new difference.
      const invoiceGross = matched.map(matchedInvoiceGross).find((amount): amount is number => Number.isFinite(amount))
      const amount = invoiceGross ?? saved.reduce((sum, line) => sum + line.amountTotal, 0)
      if (Number.isFinite(amount)) totalAmt = formatCurrency(amount)
      if (saved.length === 0) {
        feeError = `invoice ${row.id} was proposed for deposit ${deposit.id}, and no saved line was matched. This proposal cannot be submitted.`
      } else {
        const fee = saved.reduce((sum, line) => sum + (line.amountFee ?? 0), 0)
        if (saved.some(line => line.amountFee == null)) {
          feeError = `invoice ${row.id} is ${totalAmt} and the deposit lines total ${formatCurrency(saved.reduce((sum, line) => sum + (line.amountNet ?? 0), 0))}. No amount_fee is stored, so this proposal cannot be submitted.`
        } else if (cents(fee) !== 0) {
          feeAmount = formatCurrency(fee)
        }
      }
    } else {
      const paymentAmount = parsedMoney(row.paymentTotal)
      const amount = Number.isNaN(paymentAmount) ? parsedMoney(row.total) : paymentAmount
      const priced = feeForLines(row.paymentId, deposit.id, amount, saved, deposit.total)
      feeAmount = priced.feeAmount
      feeError = priced.feeError
    }
    fixes.push({
      paymentId: row.paymentId,
      invoiceId: row.id,
      customerId: row.customerId,
      txnDate: row.paymentTxnDate || row.txnDate,
      totalAmt,
      originalAccount: row.depositAccount || UNDEPOSITED_FUNDS,
      proposedAccount: UNDEPOSITED_FUNDS,
      depositToAccountRef: deposit.accountId,
      depositToAccountRefName: deposit.accountName,
      lineAmount: totalAmt,
      linkedTxnId: row.paymentId || row.id,
      linkedTxnType: row.paymentId ? "Payment" : "Invoice",
      depositId: deposit.id,
      depositTotal: formatCurrency(deposit.total),
      transactionIds: saved.map(line => line.transactionId),
      feeAmount,
      feeError,
    })
  }
  return fixes
}

// One proposal per payment. The payment moves to Undeposited Funds, and a new deposit debits the old bank account and credits Undeposited Funds by linking the payment.
export function proposeDirectPaymentFixes(rows: ReviewRow[], accountNames: Map<string, string> = new Map()): ProposedFix[] {
  const seen = new Set<string>()
  const fixes: ProposedFix[] = []
  for (const row of stepOne(rows)) {
    if (seen.has(row.paymentId)) continue
    seen.add(row.paymentId)
    fixes.push({
      paymentId: row.paymentId,
      invoiceId: row.id,
      customerId: row.customerId,
      txnDate: row.paymentTxnDate,
      totalAmt: row.paymentTotal,
      originalAccount: row.depositAccount,
      proposedAccount: UNDEPOSITED_FUNDS,
      depositToAccountRef: row.depositAccount,
      depositToAccountRefName: accountNames.get(row.depositAccount) ?? "",
      lineAmount: row.paymentTotal,
      linkedTxnId: row.paymentId,
      linkedTxnType: "Payment",
      depositId: "",
      depositTotal: row.paymentTotal,
      transactionIds: [],
      feeAmount: "",
      feeError: "",
    })
  }
  return fixes
}
