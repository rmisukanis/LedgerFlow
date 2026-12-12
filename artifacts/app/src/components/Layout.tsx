import React, { useState } from "react"
import { Link, useLocation } from "wouter"
import { 
  Network, 
  Layers,
  Search,
  Scale,
  Landmark,
  Wallet,
  ClipboardList,
  LogOut,
  Hexagon,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react"
import { AI_MODELS, setAiModel, useAiModel } from "@/lib/ai-model"
import { cn } from "@/lib/utils"

interface LayoutProps {
  children: React.ReactNode
}

export function Layout({ children }: LayoutProps) {
  const [location] = useLocation()
  const aiModel = useAiModel()
  const [navOpen, setNavOpen] = useState(() => {
    try { return localStorage.getItem("ledgerflow.nav") !== "hidden" } catch { return true }
  })
  const setNav = (open: boolean) => {
    setNavOpen(open)
    try { localStorage.setItem("ledgerflow.nav", open ? "shown" : "hidden") } catch { /* the choice still applies for this page load */ }
  }

  const navGroups = [
    { name: "Explore", color: "#38BDF8", items: [{ name: "API Explorer", href: "/api-explorer", icon: Network }] },
    { name: "Create", color: "#A78BFA", items: [{ name: "Batch Builder", href: "/batch", icon: Layers }] },
    { name: "Track", color: "#34D399", items: [{ name: "Audit", href: "/audit", icon: ClipboardList }] },
    {
      name: "Work",
      color: "#F472B6",
      items: [
        { name: "Analysis", href: "/analysis", icon: Search },
        { name: "Outside Deposits", href: "/outside-deposits", icon: Landmark },
        { name: "Banking Feed", href: "/banking-feed", icon: Wallet },
        { name: "Reconcile", href: "/reconcile", icon: Scale },
      ],
    },
  ]

  return (
    <div className="flex h-screen bg-background overflow-hidden selection:bg-primary/20">
      {/* Sidebar */}
      <div className={cn("w-64 bg-sidebar text-sidebar-foreground flex flex-col border-r border-sidebar-border shadow-xl z-10 relative", navOpen ? "" : "hidden")}>
        <div className="p-6 flex items-center gap-3">
          <div className="w-8 h-8 rounded bg-primary flex items-center justify-center shadow-inner">
            <Hexagon className="w-5 h-5 text-primary-foreground" />
          </div>
          <span className="font-bold text-lg tracking-tight">BusinessSuite</span>
        </div>

        <nav className="flex-1 px-4 space-y-4 overflow-y-auto">
          {navGroups.map((group) => (
            <div key={group.name} className="space-y-1">
              <p className="px-3 text-[11px] font-semibold uppercase tracking-wider" style={{ color: group.color }}>{group.name}</p>
              {group.items.map((item) => {
                const isActive = item.href === "/api-explorer"
                  ? ["/", "/crud", "/invoices", item.href].includes(location)
                  : location === item.href
                return (
                  <Link
                    key={item.name}
                    href={item.href}
                    className={cn(
                      "flex items-center gap-3 px-3 py-2.5 rounded-md text-sm font-medium transition-all group",
                      isActive
                        ? "shadow-sm"
                        : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                    )}
                    style={isActive ? { backgroundColor: group.color, color: "#12192B" } : undefined}
                  >
                    <item.icon className="w-4 h-4" style={{ color: isActive ? "#12192B" : group.color }} />
                    {item.name}
                  </Link>
                )
              })}
            </div>
          ))}
        </nav>

        <div className="p-4 border-t border-sidebar-border mt-auto">
          <div className="flex items-center gap-3 px-3 py-2 text-sm text-sidebar-foreground/60 hover:text-sidebar-foreground cursor-pointer transition-colors">
            <div className="w-8 h-8 rounded-full bg-sidebar-accent flex items-center justify-center border border-sidebar-border">
              <span className="font-bold text-xs">A</span>
            </div>
            <div className="flex-1 overflow-hidden">
              <p className="truncate font-medium text-sidebar-foreground">Admin User</p>
              <p className="truncate text-xs">admin@company.com</p>
            </div>
            <LogOut className="w-4 h-4 opacity-50 hover:opacity-100" />
          </div>
        </div>
      </div>

      {/* Main Content */}
      <main className="flex-1 flex flex-col overflow-hidden relative bg-muted/20">
        <div className="absolute inset-0 bg-[linear-gradient(to_right,#80808012_1px,transparent_1px),linear-gradient(to_bottom,#80808012_1px,transparent_1px)] bg-[size:24px_24px] pointer-events-none opacity-50" />
        <div className="relative z-10 flex items-center justify-between gap-4 px-8 pt-4">
          <button
            type="button"
            className="inline-flex h-9 items-center gap-2 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted"
            onClick={() => setNav(!navOpen)}
            data-testid="button-toggle-nav"
          >
            {navOpen ? <PanelLeftClose className="h-4 w-4" /> : <PanelLeftOpen className="h-4 w-4" />}
            {navOpen ? "Hide menu" : "Show menu"}
          </button>
          <label className="flex items-center gap-2 text-sm">
            <span className="font-medium text-muted-foreground">AI Model</span>
            <select
              className="h-9 rounded-md border bg-background px-3 text-sm"
              value={aiModel}
              onChange={event => setAiModel(event.target.value === "gemini" ? "gemini" : "grok")}
              data-testid="select-ai-model"
            >
              {AI_MODELS.map(model => <option key={model.value} value={model.value}>{model.label}</option>)}
            </select>
          </label>
        </div>
        <div className="flex-1 overflow-auto z-0 px-8 pb-8">
          <div className={navOpen ? "max-w-7xl mx-auto" : "max-w-none"}>
            {children}
          </div>
        </div>
      </main>
    </div>
  )
}
