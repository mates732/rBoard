import { useEffect, useState, type ReactNode } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  Bell,
  Bot,
  ChevronRight,
  LayoutDashboard,
  LogOut,
  Menu,
  Receipt,
  ScrollText,
  Settings,
  Tag,
  Users,
  X,
  PhoneCall,
  PhoneOutgoing,
  Wallet,
  BellRing,
  RotateCw,
  History,
  MessageSquare,
  MessageCircle,
  Workflow,
  CalendarDays,
  Inbox,
  Calculator,
} from "lucide-react";
import type { Me } from "../api";

/* ---------------------------------- shell --------------------------------- */

const ADMIN_NAV: NavItem[] = [
  { to: "/admin", label: "Přehled", icon: LayoutDashboard, end: true },
  { to: "/admin/klienti", label: "Klienti", icon: Users },
  { to: "/admin/asistenti", label: "Asistenti", icon: Bot },
  { to: "/admin/sazebnik", label: "Sazebník", icon: Tag },
  { to: "/admin/spotreba", label: "Spotřeba", icon: Activity },
  { to: "/admin/fakturace", label: "Fakturace", icon: Receipt },
  { to: "/admin/upozorneni", label: "Upozornění", icon: Bell },
  { to: "/admin/audit", label: "Audit log", icon: ScrollText },
  { to: "/admin/sms", label: "SMS simulátor", icon: MessageSquare },
  { to: "/admin/whatsapp", label: "WhatsApp simulátor", icon: MessageCircle },
  { to: "/admin/outbound", label: "Odchozí hovory", icon: PhoneOutgoing },
  { to: "/admin/automatizace", label: "Automatizace", icon: Workflow },
  { to: "/admin/rezervace", label: "Rezervace", icon: CalendarDays },
  { to: "/admin/crm", label: "CRM fronta", icon: Inbox },
  { to: "/admin/cenovy-engine", label: "Cenový engine", icon: Calculator },
];

/**
 * Navigace klienta – osm položek v pořadí, v jakém je majitel firmy hledá:
 * co se děje → kdo to dělá → kolik to stálo → co zaplatím → kde to změním.
 */
/**
 * Položka `feature` znamená, že se navigační odkaz zobrazí jen klientovi,
 * který má prémiovou funkci zapnutou. Je to čistě kosmetika – o datech
 * rozhoduje backend u každého endpointu.
 */
type NavItem = {
  to: string;
  label: string;
  icon: typeof LayoutDashboard;
  end?: boolean;
  feature?: string;
};

const CLIENT_NAV: NavItem[] = [
  { to: "/portal", label: "Přehled", icon: LayoutDashboard, end: true },
  { to: "/portal/asistenti", label: "Asistenti", icon: Bot },
  { to: "/portal/hovory", label: "Hovory", icon: PhoneCall },
  { to: "/portal/rezervace", label: "Rezervace", icon: CalendarDays, feature: "appointment_booking" },
  { to: "/portal/pozadavky", label: "Požadavky", icon: Inbox, feature: "crm_handoffs" },
  { to: "/portal/sms", label: "SMS", icon: MessageSquare, feature: "sms" },
  { to: "/portal/whatsapp", label: "WhatsApp", icon: MessageCircle, feature: "whatsapp" },
  { to: "/portal/outbound", label: "Odchozí hovory", icon: PhoneOutgoing, feature: "outbound_calls" },
  { to: "/portal/aktivita", label: "Aktivita", icon: History, feature: "activity_center" },
  { to: "/portal/spotreba", label: "Spotřeba", icon: Activity },
  { to: "/portal/rozpocet", label: "Rozpočet", icon: Wallet },
  { to: "/portal/notifikace", label: "Upozornění", icon: BellRing },
  { to: "/portal/fakturace", label: "Fakturace", icon: Receipt },
  { to: "/portal/nastaveni", label: "Nastavení", icon: Settings },
];

export function Shell({ user, onLogout, children }: { user: Me; onLogout: () => void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const nav = (user.role === "admin" ? ADMIN_NAV : CLIENT_NAV).filter(
    (item) => !item.feature || (user.features ?? []).includes(item.feature),
  );

  useEffect(() => setOpen(false), [location.pathname]);

  const active = nav.find((item) => (item.end ? location.pathname === item.to : location.pathname.startsWith(item.to)));
  const initials = user.name
    .split(" ")
    .map((part) => part[0])
    .slice(0, 2)
    .join("");

  return (
    <div className="shell">
      {open && <div className="scrim" onClick={() => setOpen(false)} />}
      <aside className={`sidebar ${open ? "open" : ""}`}>
        <div className="brand">
          <div className="brand-mark">r</div>
          <div>
            <div className="brand-name">rBoard</div>
            <div className="brand-sub">recepce.tech</div>
          </div>
        </div>

        {user.role === "admin" ? (
          <>
            <div className="nav-label">Provoz</div>
            {nav.slice(0, 5).map((item) => (
              <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}>
                <item.icon /> {item.label}
              </NavLink>
            ))}
            <div className="nav-label">Systém</div>
            {nav.slice(5).map((item) => (
              <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}>
                <item.icon /> {item.label}
              </NavLink>
            ))}
          </>
        ) : (
          <>
            <div className="nav-label">Můj účet</div>
            {nav.map((item) => (
              <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}>
                <item.icon /> {item.label}
              </NavLink>
            ))}
          </>
        )}

        <div className="nav-spacer" />
        <div className="side-foot">
          <div className="side-user">
            <div>
              <strong>{user.name}</strong>
              <span>{user.role === "admin" ? "Superadmin" : (user.clientName ?? "Klient")}</span>
            </div>
            <button className="btn ghost sm" title="Odhlásit" onClick={onLogout}>
              <LogOut />
            </button>
          </div>
          <div style={{ padding: "0 6px", fontSize: 11 }}>Fáze 1 · demo prostředí</div>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="row">
            <button className="btn ghost sm menu-btn" onClick={() => setOpen(true)} aria-label="Otevřít menu">
              <Menu />
            </button>
            <div className="breadcrumb">
              <span>{user.role === "admin" ? "Administrace" : "Klientský portál"}</span>
              <ChevronRight style={{ width: 13, height: 13 }} />
              <strong>{active?.label ?? "Přehled"}</strong>
            </div>
          </div>
          <div className="row topbar-actions">
            <span className={`badge topbar-role ${user.role === "admin" ? "info" : "ok"}`}>{user.role === "admin" ? "Superadmin" : "Klient"}</span>
            <button
              className="btn ghost sm"
              onClick={() => navigate(user.role === "admin" ? "/admin/upozorneni" : "/portal")}
              aria-label="Upozornění"
            >
              <Bell />
            </button>
            <div className="row" style={{ gap: 8 }}>
              <div
                className="brand-mark"
                style={{ width: 26, height: 26, fontSize: 11, background: "var(--accent-soft)", color: "var(--accent-ink)", boxShadow: "none" }}
                title={user.name}
              >
                {initials}
              </div>
              <span className="topbar-user" style={{ fontSize: 12.5, fontWeight: 550 }}>
                {user.name}
              </span>
            </div>
          </div>
        </header>
        <main className="content fade-in">{children}</main>
      </div>
    </div>
  );
}

/* -------------------------------- primitives ------------------------------- */

export function PageHead({ title, lead, actions }: { title: string; lead?: string; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {lead && <p>{lead}</p>}
      </div>
      {actions && <div className="head-actions">{actions}</div>}
    </div>
  );
}

export function Card({ title, subtitle, actions, children, flush }: {
  title?: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
  flush?: boolean;
}) {
  return (
    <section className="card">
      {title && (
        <div className="card-head">
          <div>
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          {actions}
        </div>
      )}
      <div className={`card-body ${flush ? "flush" : ""}`}>{children}</div>
    </section>
  );
}

export function Kpi({ label, value, unit, foot, children }: {
  label: string;
  value: string | number;
  unit?: string;
  foot?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="card kpi">
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">
        {value}
        {unit && <small>{unit}</small>}
      </div>
      {foot && <div className="kpi-foot">{foot}</div>}
      {children}
    </div>
  );
}

export function Delta({ current, previous, invert = false }: { current: number; previous: number; invert?: boolean }) {
  if (!previous) return <span className="delta flat">nové období</span>;
  const change = Math.round(((current - previous) / previous) * 100);
  const good = invert ? change < 0 : change > 0;
  const cls = change === 0 ? "flat" : good ? "up" : "down";
  return (
    <span className={`delta ${cls}`}>
      {/* Číslo a jednotka drží pohromadě i na 390 px; láme se až popisek. */}
      <span className="delta-value">
        {change > 0 ? "+" : ""}
        {change} %
      </span>
      <span style={{ fontWeight: 400, color: "var(--muted)" }}>proti minulému měsíci</span>
    </span>
  );
}

const CLIENT_STATUS: Record<string, { label: string; tone: string }> = {
  trial: { label: "Zkušební", tone: "info" },
  active: { label: "Aktivní", tone: "ok" },
  paused: { label: "Pozastaven", tone: "warn" },
  ended: { label: "Ukončen", tone: "neutral" },
};
const ASSISTANT_STATUS: Record<string, { label: string; tone: string }> = {
  active: { label: "Aktivní", tone: "ok" },
  inactive: { label: "Neaktivní", tone: "neutral" },
  paused: { label: "Pozastaven", tone: "warn" },
  error: { label: "Chyba", tone: "danger" },
  provisioning: { label: "Zřizuje se", tone: "info" },
};
const INVOICE_STATUS: Record<string, { label: string; tone: string }> = {
  draft: { label: "Koncept", tone: "neutral" },
  due: { label: "K úhradě", tone: "info" },
  paid: { label: "Uhrazeno", tone: "ok" },
  overdue: { label: "Po splatnosti", tone: "danger" },
  void: { label: "Storno", tone: "neutral" },
};
const SEVERITY: Record<string, { tone: string }> = {
  info: { tone: "info" },
  warning: { tone: "warn" },
  critical: { tone: "danger" },
};

export type BadgeKind = "client" | "assistant" | "invoice" | "severity";

export function StatusBadge({ kind, value }: { kind: BadgeKind; value: string }) {
  const map: Record<string, { label: string; tone: string }> =
    kind === "client"
      ? CLIENT_STATUS
      : kind === "assistant"
        ? ASSISTANT_STATUS
        : kind === "invoice"
          ? INVOICE_STATUS
          : Object.fromEntries(Object.entries(SEVERITY).map(([key, value]) => [key, { label: key, tone: value.tone }]));
  const entry = map[value] ?? { label: value, tone: "neutral" };
  return (
    <span className={`badge ${entry.tone}`}>
      <span className="badge-dot" />
      {entry.label}
    </span>
  );
}

export function MockTag({ origin }: { origin?: string }) {
  if (origin !== "mock") return null;
  return <span className="tag-origin" title="Ukázková data – nejde o produkční záznam">demo</span>;
}

export function Progress({ value, max }: { value: number; max: number }) {
  const percent = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  const tone = percent >= 100 ? "danger" : percent >= 90 ? "danger" : percent >= 75 ? "warn" : "";
  return (
    <div className="row" style={{ gap: 8 }}>
      <div className={`progress ${tone}`} style={{ flex: 1 }}>
        <span style={{ width: `${percent}%` }} />
      </div>
      <span style={{ fontSize: 11.5, color: "var(--muted)", minWidth: 32, textAlign: "right" }}>{percent} %</span>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

/**
 * Chyba načtení stránky.
 *
 * Drží nadpis stránky (aby uživatel věděl, kde je) a nabídne „Zkusit znovu“,
 * protože většina selhání je dočasná. Technickou zprávu od API zobrazujeme
 * tak, jak přišla – server nikdy neposílá interní detaily.
 */
export function ErrorState({
  title,
  message,
  onRetry,
}: {
  title: string;
  message?: string | null;
  onRetry?: () => void;
}) {
  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead title={title} />
      <Card>
        <div className="stack" style={{ gap: 12, alignItems: "flex-start" }}>
          <Empty>{message ?? "Data se nepodařilo načíst."}</Empty>
          {onRetry && (
            <button className="btn" onClick={onRetry}>
              <RotateCw size={14} /> Zkusit znovu
            </button>
          )}
        </div>
      </Card>
    </div>
  );
}

export function Toast({ message, onDone }: { message: string | null; onDone: () => void }) {
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(onDone, 3200);
    return () => clearTimeout(timer);
  }, [message, onDone]);
  if (!message) return null;
  return <div className="toast">{message}</div>;
}

export function Modal({ title, onClose, children, footer }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(event) => event.stopPropagation()} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="btn ghost sm" onClick={onClose} aria-label="Zavřít">
            <X />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

/* ---------------------------------- charts -------------------------------- */

export function BarChart({ points, height = 132, color = "var(--accent)", unit = "" }: {
  points: { label: string; value: number }[];
  height?: number;
  color?: string;
  unit?: string;
}) {
  const max = Math.max(1, ...points.map((point) => point.value));
  return (
    <div style={{ display: "flex", alignItems: "flex-end", gap: 10, height: height + 26 }}>
      {points.map((point) => (
        <div key={point.label} style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
          <div style={{ fontSize: 10.5, color: "var(--muted)", whiteSpace: "nowrap" }}>
            {point.value > 0 ? `${point.value.toLocaleString("cs-CZ")}${unit}` : ""}
          </div>
          <div
            title={`${point.label}: ${point.value.toLocaleString("cs-CZ")}${unit}`}
            style={{
              width: "100%",
              maxWidth: 46,
              height: Math.max(2, (point.value / max) * height),
              background: color,
              borderRadius: "4px 4px 2px 2px",
              opacity: point.value === 0 ? 0.25 : 0.92,
              transition: "height 240ms ease",
            }}
          />
          <div style={{ fontSize: 11, color: "var(--muted)" }}>{point.label}</div>
        </div>
      ))}
    </div>
  );
}

export function TrendChart({ series, metric }: {
  series: {
    label: string;
    calls: number;
    minutes: number;
    revenueCzk?: number;
    costCzk?: number;
  }[];
  metric: "calls" | "finance" | "minutes";
}) {
  const points = series.map((point) => ({
    label: point.label,
    values:
      metric === "calls"
        ? [{ value: point.calls, color: "var(--accent)" }]
        : metric === "minutes"
          ? [{ value: point.minutes, color: "var(--info)" }]
          : [
              // Portál finance nekreslí; chybějící hodnota je nula, ne chyba.
              { value: point.revenueCzk ?? 0, color: "var(--accent)" },
              { value: point.costCzk ?? 0, color: "var(--warn)" },
            ],
  }));
  const max = Math.max(1, ...points.flatMap((point) => point.values.map((v) => v.value)));
  const height = 150;
  return (
    <div>
      <div style={{ display: "flex", alignItems: "flex-end", gap: 16, height: height + 22 }}>
        {points.map((point) => (
          <div key={point.label} style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
            <div style={{ display: "flex", gap: 4, alignItems: "flex-end", height, width: "100%", justifyContent: "center" }}>
              {point.values.map((value, index) => (
                <div
                  key={index}
                  title={`${point.label}: ${value.value.toLocaleString("cs-CZ")}`}
                  style={{
                    width: point.values.length > 1 ? "38%" : "54%",
                    maxWidth: 34,
                    height: Math.max(2, (value.value / max) * height),
                    background: value.color,
                    borderRadius: "4px 4px 2px 2px",
                    opacity: value.value === 0 ? 0.2 : 0.92,
                  }}
                />
              ))}
            </div>
            <div style={{ fontSize: 11, color: "var(--muted)" }}>{point.label}</div>
          </div>
        ))}
      </div>
      <div className="chart-legend" style={{ marginTop: 10 }}>
        {metric === "finance" ? (
          <>
            <span><i style={{ background: "var(--accent)" }} />Tržby</span>
            <span><i style={{ background: "var(--warn)" }} />Náklady</span>
          </>
        ) : metric === "minutes" ? (
          <span><i style={{ background: "var(--info)" }} />Minuty hovorů</span>
        ) : (
          <span><i style={{ background: "var(--accent)" }} />Počet hovorů</span>
        )}
      </div>
    </div>
  );
}

export function Donut({ slices, total, label }: {
  slices: { label: string; value: number; color: string }[];
  total: number;
  label: string;
}) {
  const safeTotal = Math.max(1, total);
  let cursor = 0;
  const gradient = slices
    .map((slice) => {
      const start = cursor;
      cursor += (slice.value / safeTotal) * 100;
      return `${slice.color} ${start}% ${cursor}%`;
    })
    .join(", ");
  return (
    <div className="donut-row">
      <div
        style={{
          width: 108,
          height: 108,
          borderRadius: "50%",
          background: `conic-gradient(${gradient || "var(--surface-3) 0% 100%"})`,
          display: "grid",
          placeItems: "center",
          flex: "0 0 108px",
        }}
      >
        <div
          style={{
            width: 74,
            height: 74,
            borderRadius: "50%",
            background: "var(--surface)",
            display: "grid",
            placeItems: "center",
            textAlign: "center",
            lineHeight: 1.2,
          }}
        >
          <div>
            <div style={{ fontSize: 16, fontWeight: 620 }}>{label}</div>
          </div>
        </div>
      </div>
      <div className="donut-legend">
        {slices.length === 0 && <span style={{ color: "var(--muted)" }}>Zatím žádná data.</span>}
        {slices.map((slice) => (
          <div key={slice.label}>
            <span className="lbl"><i style={{ background: slice.color }} />{slice.label}</span>
            <span className="mono" style={{ color: "var(--muted)" }}>{slice.value.toLocaleString("cs-CZ")} Kč</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export const SERVICE_LABELS: Record<string, string> = {
  vapi: "Vapi – hovory",
  sms: "SMS",
  whatsapp: "WhatsApp",
  email: "E-mail",
  other: "Ostatní",
};
