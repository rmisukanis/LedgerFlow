import { useEffect, useMemo, useState } from "react"
import { Upload, Loader2, CheckCircle2, AlertTriangle, Bot } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { formatCurrency } from "@/lib/utils"
import { fmtDate } from "@/lib/dates"
import { aiModelLabel, getAiModel } from "@/lib/ai-model"
import { parseStatementWorkbook, statementProof, type ParsedStatement, type StatementLine } from "@/lib/reconcile-statement"

const RUN = `${import.meta.env.BASE_URL}api/qb/explorer/run`
const RECONCILE = `${import.meta.env.BASE_URL}api/reconcile`
const label = "block text-xs font-semibold text-muted-foreground uppercase tracking-wider"
const selectCls = "w-full h-10 rounded-md border bg-background px-3 text-sm"

interface Account { id: string; name: string; type: string }
interface AgentLine {
  id: number
  date: string
  description: string
  amount: string
  category: string
  flag: string
  status: string
  matchKind: string
  qbEntity: string
  qbId: string
  qbName: string
  reason: string
}
interface AgentSession {
  id: number
  bankAccountId: string
  bankAccountName: string
  fileName: string
  beginningBalance: string
  endingBalance: string
  statementCount: number
  qbCount: number
  status: string
}

async function qbGet(path: string, query: string) {
  const r = await fetch(RUN, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method: "GET", path, query }),
  })
  const j = await r.json()
  if (!r.ok || j.status >= 300) throw new Error(j.data?.Fault?.Error?.[0]?.Detail ?? j.data?.detail ?? j.error ?? "QuickBooks request failed")
  return j.data as Record<string, unknown>
}

function moneyText(value: number) {
  return formatCurrency(value)
}

export default function ReconcilePage() {
  const [accounts, setAccounts] = useState<Account[]>([])
  const [accountId, setAccountId] = useState("")
  const [fileName, setFileName] = useState("")
  const [parsed, setParsed] = useState<ParsedStatement | null>(null)
  const [beginning, setBeginning] = useState("")
  const [ending, setEnding] = useState("")
  const [busy, setBusy] = useState(false)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [session, setSession] = useState<AgentSession | null>(null)
  const [lines, setLines] = useState<AgentLine[]>([])
  const [log, setLog] = useState<string[]>([])

  useEffect(() => {
    qbGet("/query", new URLSearchParams({ query: "SELECT Id, Name, AccountType FROM Account WHERE AccountType IN ('Bank', 'Credit Card') MAXRESULTS 200" }).toString())
      .then(d => {
        const rows = ((d.QueryResponse as Record<string, unknown>)?.Account as Record<string, string>[]) ?? []
        setAccounts(rows.map(r => ({ id: r.Id, name: r.Name, type: r.AccountType })))
      })
      .catch(e => setError(e.message))
  }, [])

  const account = accounts.find(item => item.id === accountId)
  const beginningNumber = Number(beginning)
  const endingNumber = Number(ending)
  const proof = useMemo(() => {
    if (!parsed || !Number.isFinite(beginningNumber) || !Number.isFinite(endingNumber)) return null
    return statementProof(beginningNumber, endingNumber, parsed.lines)
  }, [parsed, beginningNumber, endingNumber])

  const onFile = async (file: File) => {
    setError(null)
    setSession(null)
    setLines([])
    setLog([])
    try {
      const next = parseStatementWorkbook(await file.arrayBuffer())
      setParsed(next)
      setFileName(file.name)
      setBeginning(next.beginning == null ? "" : next.beginning.toFixed(2))
      setEnding(next.ending == null ? "" : next.ending.toFixed(2))
    } catch (e) {
      setParsed(null)
      setFileName("")
      setError(e instanceof Error ? e.message : "Could not read the statement file.")
    }
  }

  const accept = async () => {
    if (!account || !parsed || !proof) return
    if (!Number.isFinite(beginningNumber) || !Number.isFinite(endingNumber)) {
      setError("Enter the beginning and ending balances.")
      return
    }
    setBusy(true)
    setError(null)
    try {
      const created = await fetch(RECONCILE, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bankAccountId: account.id,
          bankAccountName: account.name,
          fileName,
          beginning: beginningNumber,
          ending: endingNumber,
          lines: parsed.lines,
        }),
      })
      const body = await created.json()
      if (!created.ok) throw new Error(body.error ?? "Could not save the statement.")
      setSession(body.session)
      setLines(body.lines ?? [])
      setRunning(true)
      const provider = getAiModel()
      const ran = await fetch(`${RECONCILE}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: body.session.id, provider }),
      })
      const result = await ran.json()
      if (!ran.ok) throw new Error(result.error ?? `${aiModelLabel(provider)} could not finish the reconcile.`)
      setSession(result.session)
      setLines(result.lines ?? [])
      setLog(Array.isArray(result.log) ? result.log : [])
    } catch (e) {
      setError(e instanceof Error ? e.message : "The reconcile agent could not start.")
    } finally {
      setBusy(false)
      setRunning(false)
    }
  }

  const setStatus = async (id: number, status: "accepted" | "rejected") => {
    setError(null)
    try {
      const response = await fetch(`${RECONCILE}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, status }),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(body.error ?? "Could not update that line.")
      setLines(current => current.map(line => line.id === id ? body.line : line))
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not update that line.")
    }
  }

  const counts = useMemo(() => ({
    duplicates: lines.filter(line => line.flag.includes("duplicate")).length,
    missing: lines.filter(line => line.flag.includes("missing")).length,
    proposed: lines.filter(line => line.status === "proposed").length,
    unmatched: lines.filter(line => line.status === "unmatched").length,
    accepted: lines.filter(line => line.status === "accepted").length,
    rejected: lines.filter(line => line.status === "rejected").length,
  }), [lines])

  const categoryLabel = (line: StatementLine) => line.category === "deposit" ? "Deposit" : line.category === "withdrawal" ? "Withdrawal" : "Transfer"

  return (
    <div className="space-y-6 pb-12">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Bank Reconciliation</h1>
        <p className="text-muted-foreground mt-1">Upload a one-tab statement, confirm the balances, then let the agent categorize deposits against QuickBooks. You still accept or reject each match.</p>
      </div>

      <Card>
        <CardContent className="p-5 space-y-5">
          <div className="grid md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className={label}>1. Bank account</label>
              <select className={selectCls} value={accountId} onChange={e => setAccountId(e.target.value)} data-testid="select-bank-account">
                <option value="">{accounts.length ? "Select account" : "Loading…"}</option>
                {accounts.map(a => <option key={a.id} value={a.id}>{a.name} ({a.id}) · {a.type}</option>)}
              </select>
            </div>
            <div className="space-y-1.5">
              <label className={label}>2. Bank statement (CSV)</label>
              <label className="inline-flex items-center gap-2 h-10 px-4 rounded-md border text-sm font-medium cursor-pointer hover:bg-muted">
                <Upload className="w-4 h-4" />{fileName || "Choose CSV file"}
                <input type="file" accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="hidden" data-testid="input-statement"
                  onChange={e => { const f = e.target.files?.[0]; if (f) void onFile(f); e.target.value = "" }} />
              </label>
              <p className="text-xs text-muted-foreground">Rows 1–4 hold beginning balance, ending balance, and statement month. Transactions start on row 5.</p>
            </div>
          </div>
        </CardContent>
      </Card>

      {parsed && (
        <Card>
          <div className="px-5 py-3 border-b text-sm font-semibold">Confirm statement totals</div>
          <CardContent className="p-5 space-y-4">
            {parsed.notes.length > 0 && <p className="text-sm text-amber-700">{parsed.notes.join(" ")}</p>}
            <div className="grid md:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className={label} htmlFor="beginning-balance">Beginning balance</label>
                <Input id="beginning-balance" value={beginning} onChange={e => setBeginning(e.target.value)} data-testid="input-beginning-balance" />
              </div>
              <div className="space-y-1.5">
                <label className={label} htmlFor="ending-balance">Ending balance</label>
                <Input id="ending-balance" value={ending} onChange={e => setEnding(e.target.value)} data-testid="input-ending-balance" />
              </div>
            </div>
            {proof && (
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                <div><div className={label}>Transactions</div><div className="text-lg font-semibold">{parsed.lines.length}{parsed.listedCount != null ? ` · listed ${parsed.listedCount}` : ""}</div></div>
                <div><div className={label}>Deposits</div><div className="text-lg font-semibold tabular-nums text-emerald-700">{moneyText(proof.deposits)}</div></div>
                <div><div className={label}>Withdrawals</div><div className="text-lg font-semibold tabular-nums text-rose-600">{moneyText(proof.withdrawals)}</div></div>
                <div><div className={label}>Transfers (net)</div><div className="text-lg font-semibold tabular-nums">{moneyText(proof.transfers)}</div></div>
                <div><div className={label}>Transaction total</div><div className="text-lg font-semibold tabular-nums">{moneyText(proof.sum)}</div></div>
                <div><div className={label}>Beginning + transactions</div><div className="text-lg font-semibold tabular-nums">{moneyText(proof.computed)}</div></div>
                <div>
                  <div className={label}>Ending check</div>
                  <div className={`text-lg font-semibold tabular-nums ${proof.balanced ? "text-emerald-700" : "text-rose-600"}`}>{proof.balanced ? "Balances" : moneyText(proof.computed - endingNumber)}</div>
                </div>
                <div><div className={label}>Statement month</div><div className="text-lg font-semibold">{parsed.statementMonth || `${fmtDate(parsed.periodStart)} – ${fmtDate(parsed.periodEnd)}`}</div></div>
              </div>
            )}
            {!proof?.balanced && proof && <p className="text-sm text-rose-600">Beginning plus the signed transactions does not equal the ending balance. Fix the balances or the file before accepting.</p>}
            {parsed.listedCount != null && parsed.listedCount !== parsed.lines.length && (
              <p className="text-sm text-amber-700">Rows 1–4 listed {parsed.listedCount} transactions; {parsed.lines.length} were read from row 5 on.</p>
            )}
            <div className="overflow-auto max-h-64 border rounded-md">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-muted"><tr>
                  <th className="text-left px-3 py-2">Date</th>
                  <th className="text-left px-3 py-2">Description</th>
                  <th className="text-left px-3 py-2">Category</th>
                  <th className="text-right px-3 py-2">Amount</th>
                </tr></thead>
                <tbody>
                  {parsed.lines.map((line, i) => (
                    <tr key={`${line.date}-${i}`} className="border-t">
                      <td className="px-3 py-1.5 font-mono">{fmtDate(line.date)}</td>
                      <td className="px-3 py-1.5">{line.description}</td>
                      <td className="px-3 py-1.5">{categoryLabel(line)}</td>
                      <td className={`px-3 py-1.5 text-right tabular-nums ${line.amount < 0 ? "text-rose-600" : "text-emerald-700"}`}>{moneyText(line.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Button onClick={() => void accept()} disabled={!accountId || !proof?.balanced || busy} data-testid="button-accept-statement">
              {busy ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Bot className="w-4 h-4 mr-2" />}
              {running ? "Agent working…" : "Accept totals and start agent"}
            </Button>
          </CardContent>
        </Card>
      )}

      {error && <p className="text-sm text-rose-600">{error}</p>}

      {session && (
        <>
          <Card className={session.status === "ready" ? "border-emerald-300" : "border-amber-300"}>
            <CardContent className="p-5 space-y-3" data-testid="reconcile-agent-summary">
              <div className="flex items-center gap-2">
                {session.status === "ready"
                  ? <Badge className="bg-emerald-600"><CheckCircle2 className="w-3.5 h-3.5 mr-1" />Deposits categorized</Badge>
                  : <Badge className="bg-amber-500"><AlertTriangle className="w-3.5 h-3.5 mr-1" />Needs review</Badge>}
                <span className="text-sm text-muted-foreground">{session.fileName} · {session.bankAccountName}</span>
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                <div><div className={label}>Statement lines</div><div className="text-lg font-semibold">{session.statementCount}</div></div>
                <div><div className={label}>QuickBooks register</div><div className="text-lg font-semibold">{session.qbCount}</div></div>
                <div><div className={label}>Duplicates / missing</div><div className="text-lg font-semibold">{counts.duplicates} · {counts.missing}</div></div>
                <div><div className={label}>Accepted / rejected</div><div className="text-lg font-semibold">{counts.accepted} · {counts.rejected}</div></div>
              </div>
              {log.length > 0 && (
                <ul className="text-sm space-y-1 text-muted-foreground">
                  {log.map((item, i) => <li key={i}>{item}</li>)}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <div className="px-5 py-3 border-b text-sm font-semibold">Agent categories ({lines.length})</div>
            <div className="overflow-auto max-h-[640px]">
              <table className="w-full text-xs" data-testid="table-reconcile-agent">
                <thead className="sticky top-0 bg-muted">
                  <tr>
                    {["Date", "Description", "Category", "Amount", "Flags", "Match", "Reason", ""].map(heading => (
                      <th key={heading} className="text-left px-3 py-2 whitespace-nowrap">{heading}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {lines.map(line => (
                    <tr key={line.id} className="border-t align-top">
                      <td className="px-3 py-1.5 font-mono whitespace-nowrap">{fmtDate(line.date)}</td>
                      <td className="px-3 py-1.5">{line.description}</td>
                      <td className="px-3 py-1.5 capitalize">{line.category}</td>
                      <td className={`px-3 py-1.5 text-right tabular-nums whitespace-nowrap ${Number(line.amount) < 0 ? "text-rose-600" : "text-emerald-700"}`}>{moneyText(Number(line.amount))}</td>
                      <td className="px-3 py-1.5">{line.flag.replace(/,/g, ", ") || "—"}</td>
                      <td className="px-3 py-1.5 whitespace-nowrap">
                        {line.qbEntity ? `${line.qbEntity} ${line.qbId}${line.qbName ? ` · ${line.qbName}` : ""}` : line.matchKind === "later" ? "Later" : line.status === "unmatched" ? "Unmatched" : "—"}
                      </td>
                      <td className="px-3 py-1.5">{line.reason}</td>
                      <td className="px-3 py-1.5 whitespace-nowrap">
                        {line.category === "deposit" && (line.status === "proposed" || line.status === "unmatched" || line.status === "accepted" || line.status === "rejected") && (
                          <div className="flex gap-1">
                            <Button size="sm" variant={line.status === "accepted" ? "default" : "outline"} disabled={line.status === "accepted"} onClick={() => void setStatus(line.id, "accepted")} data-testid={`button-accept-${line.id}`}>Accept</Button>
                            <Button size="sm" variant={line.status === "rejected" ? "destructive" : "outline"} disabled={line.status === "rejected"} onClick={() => void setStatus(line.id, "rejected")} data-testid={`button-reject-${line.id}`}>Reject</Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </div>
  )
}
