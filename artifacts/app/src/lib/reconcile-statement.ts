import * as XLSX from "xlsx"

export type StatementCategory = "deposit" | "withdrawal" | "transfer"

export interface StatementLine {
  date: string
  description: string
  amount: number
  category: StatementCategory
}

export interface ParsedStatement {
  beginning: number | null
  ending: number | null
  listedCount: number | null
  statementMonth: string
  periodStart: string
  periodEnd: string
  lines: StatementLine[]
  sheetNames: string[]
  notes: string[]
}

const TRANSFER = /\b(transfer|xfer|x-fer|tfr|trnsfr)\b/i
const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]
const MONTH_TOKEN = `${MONTH_NAMES.join("|")}|${MONTH_NAMES.map(name => name.slice(0, 3)).join("|")}`

function moneyOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value * 100) / 100
  const text = String(value ?? "").trim()
  if (!text || /[a-z]/i.test(text) && !/[0-9]/.test(text)) return null
  const neg = /^\(.*\)$/.test(text) || text.startsWith("-") || /DR$/i.test(text)
  const n = Number(text.replace(/[^0-9.]/g, ""))
  if (!Number.isFinite(n) || text.replace(/[^0-9.]/g, "") === "") return null
  return Math.round((neg ? -n : n) * 100) / 100
}

function utcStamp(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`
}

function fromExcelSerial(serial: number): string {
  if (!Number.isFinite(serial) || serial < 20000 || serial > 80000) return ""
  const ssf = (XLSX as { SSF?: { parse_date_code?: (n: number) => { y: number; m: number; d: number } | null } }).SSF
  const parsed = ssf?.parse_date_code?.(serial)
  if (parsed?.y && parsed.m >= 1 && parsed.d >= 1) {
    return `${parsed.y}-${String(parsed.m).padStart(2, "0")}-${String(parsed.d).padStart(2, "0")}`
  }
  const date = new Date(Math.round((serial - 25569) * 86400 * 1000))
  if (Number.isNaN(date.getTime())) return ""
  return utcStamp(date)
}

function isoDate(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return utcStamp(value)
  if (typeof value === "number") {
    const compact = String(Math.trunc(value))
    if (/^(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(compact)) {
      return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`
    }
    return fromExcelSerial(value)
  }
  const text = String(value ?? "").replace(/[\u00a0\u2007\u202f]/g, " ").replace(/^[='\s]+/, "").trim()
  if (!text) return ""
  if (/^\d{5}(?:\.\d+)?$/.test(text)) return fromExcelSerial(Number(text))
  const iso = text.match(/(20\d{2})[/\-.](\d{1,2})[/\-.](\d{1,2})/)
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`
  const mdY = text.match(/(\d{1,2})[/\-.]\s*(\d{1,2})[/\-.]\s*(\d{2,4})/)
  if (mdY) {
    const year = mdY[3].length === 2 ? `20${mdY[3]}` : mdY[3]
    const month = Number(mdY[1])
    const day = Number(mdY[2])
    if (month > 12 && day <= 12) return `${year}-${String(day).padStart(2, "0")}-${String(month).padStart(2, "0")}`
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
  }
  const monthNum = (token: string) => MONTH_NAMES.findIndex(name => name === token || name.slice(0, 3) === token) + 1
  const yearOf = (raw: string) => {
    const year = Number(raw)
    return year > 0 && year < 100 ? year + 2000 : year
  }
  const namedLong = text.match(new RegExp(`\\b(${MONTH_TOKEN})\\b[,\\s]+(\\d{1,2})(?:st|nd|rd|th)?[,\\s]+(20\\d{2}|\\d{2})\\b`, "i"))
  if (namedLong) return `${yearOf(namedLong[3])}-${String(monthNum(namedLong[1].toLowerCase())).padStart(2, "0")}-${namedLong[2].padStart(2, "0")}`
  const namedDayFirst = text.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?[\\s/\\-.]+(${MONTH_TOKEN})[\\s/\\-.,]+(20\\d{2}|\\d{2})\\b`, "i"))
  if (namedDayFirst) return `${yearOf(namedDayFirst[3])}-${String(monthNum(namedDayFirst[2].toLowerCase())).padStart(2, "0")}-${namedDayFirst[1].padStart(2, "0")}`
  const namedMonthYear = text.match(new RegExp(`\\b(${MONTH_TOKEN})\\b[,\\s]+(20\\d{2})\\b`, "i"))
  if (namedMonthYear) return `${namedMonthYear[2]}-${String(monthNum(namedMonthYear[1].toLowerCase())).padStart(2, "0")}-01`
  if (!/[a-z]{3,}/i.test(text) || !/\d{2,4}/.test(text)) return ""
  const parsed = new Date(text)
  return Number.isNaN(parsed.getTime()) ? "" : utcStamp(parsed)
}

function readCell(sheet: XLSX.WorkSheet, r: number, c: number): unknown {
  const cell = sheet[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined
  if (!cell) return ""
  if (cell.t === "d" && cell.v instanceof Date && !Number.isNaN(cell.v.getTime())) return cell.v
  if (cell.t === "n" && typeof cell.v === "number") {
    const formatted = String(cell.w ?? "").trim()
    if (cell.z && /[mdy]/i.test(String(cell.z)) || isoDate(formatted)) return formatted || fromExcelSerial(cell.v) || cell.v
    return cell.v
  }
  const formatted = String(cell.w ?? "").trim()
  if (formatted && isoDate(formatted)) return formatted
  return cell.v ?? formatted
}

function gridOf(sheet: XLSX.WorkSheet): unknown[][] {
  const range = XLSX.utils.decode_range(sheet["!ref"] || "A1")
  const lastRow = Math.max(range.e.r, 4)
  const lastCol = Math.max(range.e.c, 5)
  const rows: unknown[][] = []
  for (let r = 0; r <= lastRow; r++) {
    const row: unknown[] = []
    for (let c = 0; c <= lastCol; c++) row.push(readCell(sheet, r, c))
    rows.push(row)
  }
  return rows
}

function labeledMoney(rows: unknown[][], pattern: RegExp): number | null {
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      if (!pattern.test(String(row[i] ?? ""))) continue
      for (let j = i + 1; j < row.length; j++) {
        const amount = moneyOf(row[j])
        if (amount != null) return amount
      }
      const joined = row.map(cell => String(cell ?? "")).join(" ")
      const match = joined.match(pattern)
      if (match) {
        const rest = joined.slice((match.index ?? 0) + match[0].length)
        const amount = moneyOf(rest.match(/-?\(?\$?[0-9][0-9,]*(?:\.[0-9]+)?\)?/)?.[0] ?? "")
        if (amount != null) return amount
      }
    }
  }
  return null
}

function labeledCount(rows: unknown[][]): number | null {
  const pattern = /(?:number of )?(?:transactions|items|activity count)/i
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      if (!pattern.test(String(row[i] ?? ""))) continue
      for (let j = i + 1; j < row.length; j++) {
        const n = Number(String(row[j] ?? "").replace(/[^0-9]/g, ""))
        if (Number.isFinite(n) && n > 0) return n
      }
    }
  }
  return null
}

function headerIndex(row: unknown[]): { date: number; desc: number; amount: number; debit: number; credit: number; type: number } | null {
  const cells = row.map(cell => String(cell ?? "").trim().toLowerCase())
  const find = (re: RegExp) => cells.findIndex(cell => re.test(cell))
  const date = find(/^date$|txn date|posted|trans(?:action)? date/)
  const desc = find(/desc|memo|payee|detail|narrat|name|particular/)
  const amount = find(/^amount$|amount \(usd\)|net amount/)
  const debit = find(/debit|withdraw|paid out|money out|withdrawal/)
  const credit = find(/credit|deposit|paid in|money in/)
  const type = find(/^type$|category|tran type|transaction type/)
  if (date < 0) return null
  if (amount < 0 && debit < 0 && credit < 0) return null
  return { date, desc, amount, debit, credit, type }
}

function classify(description: string, type: string, amount: number): StatementCategory {
  if (TRANSFER.test(type) || TRANSFER.test(description)) return "transfer"
  if (amount >= 0) return "deposit"
  return "withdrawal"
}

function monthBounds(year: number, month: number) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || year < 2000 || year > 2100 || month < 1 || month > 12) return null
  const last = new Date(year, month, 0).getDate()
  const mm = String(month).padStart(2, "0")
  const name = MONTH_NAMES[month - 1]
  return { start: `${year}-${mm}-01`, end: `${year}-${mm}-${String(last).padStart(2, "0")}`, label: `${name[0].toUpperCase()}${name.slice(1)} ${year}` }
}

function parseMonthValue(value: unknown): ReturnType<typeof monthBounds> {
  const iso = isoDate(value)
  if (iso) return monthBounds(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)))
  const text = String(value ?? "").trim()
  if (!text) return null
  const named = text.match(new RegExp(`\\b(${MONTH_NAMES.join("|")})\\b(?:\\s+|[,/\\-]+)?(\\d{2,4})?`, "i"))
  if (named) {
    const month = MONTH_NAMES.indexOf(named[1].toLowerCase()) + 1
    let year = Number(named[2] || text.match(/\b(\d{4})\b/)?.[1] || "")
    if (year > 0 && year < 100) year += 2000
    return monthBounds(year, month)
  }
  const yearFirst = text.match(/^(\d{4})[/-](\d{1,2})(?:[/-]\d{1,2})?$/)
  if (yearFirst) return monthBounds(Number(yearFirst[1]), Number(yearFirst[2]))
  const monthFirst = text.match(/^(\d{1,2})[/-](\d{4})$/)
  if (monthFirst) return monthBounds(Number(monthFirst[2]), Number(monthFirst[1]))
  return null
}

function labeledMonth(rows: unknown[][]): ReturnType<typeof monthBounds> | null {
  const label = /statement\s*month|statement\s*date|stmt\s*month|\bmonth\b|\bperiod\b/i
  for (const row of rows) {
    const index = row.findIndex(cell => label.test(String(cell ?? "")))
    if (index < 0) continue
    const found = parseMonthValue(row[index])
      || row.slice(index + 1).map(parseMonthValue).find(Boolean)
      || parseMonthValue(row.map(cell => String(cell ?? "")).join(" "))
    if (found) return found
  }
  for (const row of rows) {
    for (const cell of row) {
      const found = parseMonthValue(cell)
      if (found) return found
    }
  }
  return null
}

function readTransactions(rows: unknown[][]): StatementLine[] {
  const first = rows[0] ?? []
  const cols = headerIndex(first) ?? (isoDate(first[0]) ? { date: 0, desc: 1, amount: 2, debit: -1, credit: -1, type: 3 } : null)
  if (!cols) throw new Error("Row 5 needs a header (date and amount) or the first transaction.")
  const body = headerIndex(first) ? rows.slice(1) : rows
  const lines: StatementLine[] = []
  for (const row of body) {
    const date = isoDate(row[cols.date])
    let amount: number | null = null
    if (cols.amount >= 0) amount = moneyOf(row[cols.amount])
    else {
      const debit = cols.debit >= 0 ? moneyOf(row[cols.debit]) : null
      const credit = cols.credit >= 0 ? moneyOf(row[cols.credit]) : null
      if (debit != null || credit != null) amount = Math.abs(credit ?? 0) - Math.abs(debit ?? 0)
    }
    const description = cols.desc >= 0 ? String(row[cols.desc] ?? "").trim() : ""
    const type = cols.type >= 0 ? String(row[cols.type] ?? "").trim() : ""
    if (!date || amount == null || amount === 0) continue
    lines.push({ date, description, amount, category: classify(description, type, amount) })
  }
  return lines
}

export function parseStatementWorkbook(buffer: ArrayBuffer | Uint8Array): ParsedStatement {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  const workbook = XLSX.read(bytes, { type: "array", cellDates: true })
  const names = workbook.SheetNames
  if (names.length === 0) throw new Error("The file has no sheets.")
  const notes: string[] = []
  const rows = gridOf(workbook.Sheets[names[0]])
  if (rows.length < 5) throw new Error("The file needs rows 1–4 for balances and month, and transactions starting on row 5.")
  const headerRows = rows.slice(0, 4)
  let beginning = labeledMoney(headerRows, /begin(?:ning)?(?: balance)?|opening(?: balance)?|starting(?: balance)?|prior(?: balance)?/i)
  let ending = labeledMoney(headerRows, /end(?:ing)?(?: balance)?|closing(?: balance)?|ending bal/i)
  if (beginning == null) beginning = headerRows.map(row => row.map(moneyOf).find(value => value != null) ?? null).find(value => value != null) ?? null
  if (ending == null) {
    const amounts = headerRows.flatMap(row => row.map(moneyOf).filter((value): value is number => value != null))
    ending = amounts.find(value => value !== beginning) ?? null
  }
  const month = labeledMonth(headerRows)
  const listedCount = labeledCount(headerRows)
  const lines = readTransactions(rows.slice(4))
  if (lines.length === 0) throw new Error("No dated amounts were found starting at row 5.")
  const dates = lines.map(line => line.date).sort()
  if (beginning == null) notes.push("Beginning balance was not found. Enter it before accepting.")
  if (ending == null) notes.push("Ending balance was not found. Enter it before accepting.")
  if (!month) {
    const preview = headerRows.map((row, i) => {
      const cells = row.slice(0, 4).map(cell => String(cell ?? "").trim()).filter(Boolean)
      return cells.length ? `R${i + 1} ${cells.join(" | ")}` : ""
    }).filter(Boolean).join("; ")
    notes.push(preview ? `Statement month was not found in rows 1–4 (${preview}).` : "Statement month was not found in rows 1–4.")
  }
  return {
    beginning,
    ending,
    listedCount,
    statementMonth: month?.label ?? "",
    periodStart: month?.start ?? dates[0],
    periodEnd: month?.end ?? dates[dates.length - 1],
    lines,
    sheetNames: names.slice(0, 1),
    notes,
  }
}

export function statementProof(beginning: number, ending: number, lines: StatementLine[]) {
  const sum = Math.round(lines.reduce((total, line) => total + line.amount, 0) * 100) / 100
  const computed = Math.round((beginning + sum) * 100) / 100
  const deposits = Math.round(lines.filter(line => line.category === "deposit").reduce((total, line) => total + line.amount, 0) * 100) / 100
  const withdrawals = Math.round(lines.filter(line => line.category === "withdrawal").reduce((total, line) => total + line.amount, 0) * 100) / 100
  const transfers = Math.round(lines.filter(line => line.category === "transfer").reduce((total, line) => total + line.amount, 0) * 100) / 100
  return {
    sum,
    computed,
    deposits,
    withdrawals,
    transfers,
    balanced: computed === Math.round(ending * 100) / 100,
  }
}
