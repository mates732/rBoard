import { useState } from "react";
import { ExternalLink, SlidersHorizontal } from "lucide-react";
import { api, czk2, num, type Assistant, type BudgetProfile } from "../api";
import { Modal, Progress } from "./ui";

/* ------------------------------- malé prvky ------------------------------- */

/** Přepínač (checkbox stylizovaný jako switch). Exportovaný pro admin UI. */
export function Switch({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <label className="switch-row">
      <span className={`switch ${checked ? "on" : ""}`}>
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span className="switch-knob" />
      </span>
      <span className="switch-text">
        <span className="switch-label">{label}</span>
        {hint && <span className="switch-hint">{hint}</span>}
      </span>
    </label>
  );
}

/** Kompaktní pruh rozpočtu do tabulky klientů. */
export function BudgetBar({ budget, used, remaining }: { budget: number; used: number; remaining: number | null }) {
  if (!budget) {
    return <span className="cell-sub" style={{ whiteSpace: "nowrap" }}>bez limitu</span>;
  }
  return (
    <div style={{ minWidth: 128 }}>
      <Progress value={used} max={budget} />
      <div className="cell-sub" style={{ marginTop: 2, whiteSpace: "nowrap" }}>
        zbývá {czk2(remaining ?? 0)}
      </div>
    </div>
  );
}

/** Stavový štítek pro post-budget režim. */
export function PostBudgetBadge({ enabled, over }: { enabled: boolean; over: boolean }) {
  if (over) return <span className="badge warn">čerpá nad rozpočet</span>;
  if (enabled) return <span className="badge info">pokračuje</span>;
  return <span className="badge neutral">pozastaví se</span>;
}

/* ------------------------------- panel rozpočtu ------------------------------ */

export function BudgetPanel({
  clientId,
  budget,
  rates,
  onSaved,
  onToast,
  onEditRates,
}: {
  clientId: string;
  budget: BudgetProfile;
  rates: { service: string; unit: string; rate_czk: string }[];
  onSaved: () => void;
  onToast: (message: string) => void;
  onEditRates: () => void;
}) {
  const [amount, setAmount] = useState<number>(budget.budgetCzk);
  const [enabled, setEnabled] = useState<boolean>(budget.postBudgetEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dirty = amount !== budget.budgetCzk || enabled !== budget.postBudgetEnabled;
  // Metriky ukazují náhled s právě zadanou částkou: dokud se neuloží, je to
  // odhad, ne skutečnost – a UI to tak i řekne (viz `dirty` níže).
  const percent = amount > 0 ? Math.min(100, Math.round((budget.usedCzk / amount) * 1000) / 10) : 0;
  const remaining = amount > 0 ? Math.max(0, Math.round((amount - budget.usedCzk) * 100) / 100) : 0;
  const over = amount > 0 && budget.usedCzk >= amount;
  // Podíl spotřeby nad rozpočet vůči rozpočtu, jen pro vizuální pruh.
  const postShare =
    amount > 0 && budget.postBudgetCzk > 0
      ? Math.min(100, Math.round((budget.postBudgetCzk / amount) * 100))
      : 0;
  const trackLabel =
    amount > 0
      ? `Vyčerpáno ${num(percent, 1)} % rozpočtu${budget.postBudgetCzk > 0 ? `, nad rozpočet ${czk2(budget.postBudgetCzk)}` : ""}.`
      : "Bez měsíčního limitu.";

  // Slider jde do 50 000 Kč, ale přesné částky nad rámec lze zadat ručně.
  const sliderMax = Math.max(50_000, Math.ceil(amount / 5_000) * 5_000);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ paused: string[]; changed: boolean }>(`/admin/clients/${clientId}/budget`, {
        method: "PATCH",
        body: JSON.stringify({ monthly_budget_czk: amount, post_budget_enabled: enabled }),
      });
      onToast(
        result.paused.length
          ? "Rozpočet uložen. Asistent byl pozastaven, protože rozpočet je vyčerpán."
          : "Rozpočet byl uložen.",
      );
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Uložení rozpočtu se nezdařilo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      {error && <div className="error-box">{error}</div>}

      <div className="budget-meters">
        <div>
          <div className="kpi-label">Měsíční rozpočet</div>
          <div className="budget-figure">{amount > 0 ? czk2(amount) : "bez limitu"}</div>
        </div>
        <div>
          <div className="kpi-label">Vyčerpáno</div>
          <div className="budget-figure">{czk2(budget.usedCzk)}</div>
        </div>
        <div>
          <div className="kpi-label">Zbývá</div>
          <div className={`budget-figure ${over ? "danger" : ""}`}>{amount > 0 ? czk2(remaining) : "—"}</div>
        </div>
        <div>
          <div className="kpi-label">Využito</div>
          <div className={`budget-figure ${percent >= 90 ? "danger" : percent >= 75 ? "warn" : ""}`}>
            {amount > 0 ? `${num(percent, 1)} %` : "—"}
          </div>
        </div>
      </div>

      {/*
        Jeden pruh, který ukazuje obojí: kolik z rozpočtu je pryč a kolik
        navíc se spotřebovalo nad ním. Dvě oddělené části mají smysl jen
        u režimu „pokračuje“ – jinak nad rozpočet nic neběží.
      */}
      <div className="budget-track-wrap">
        <div className="budget-track" role="img" aria-label={trackLabel}>
          {amount > 0 && (
            <span
              className={`budget-track-budget ${percent >= 90 ? "danger" : percent >= 75 ? "warn" : ""}`}
              style={{ width: `${Math.min(100, percent)}%` }}
            />
          )}
          {amount > 0 && postShare > 0 && (
            <span className="budget-track-post" style={{ width: `${postShare}%` }} />
          )}
          {amount <= 0 && <span className="budget-track-budget" style={{ width: "100%" }} />}
        </div>
        <div className="budget-track-scale cell-sub">
          {amount <= 0 ? (
            <span>Bez měsíčního limitu – veškerá spotřeba je běžná.</span>
          ) : (
            <>
              <span>{czk2(budget.usedCzk)} z {czk2(amount)}</span>
              {budget.postBudgetCzk > 0 && (
                <span className="post">+ {czk2(budget.postBudgetCzk)} nad rozpočet</span>
              )}
            </>
          )}
        </div>
        {dirty && (
          <span className="cell-sub">
            Náhled s novou částkou. Skutečné čerpání se přepočítá až po uložení.
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor={`budget-amount-${clientId}`}>Výše měsíčního rozpočtu</label>
        <input
          id={`budget-slider-${clientId}`}
          className="slider"
          type="range"
          min={0}
          max={sliderMax}
          step={500}
          value={Math.min(amount, sliderMax)}
          onChange={(e) => setAmount(Number(e.target.value))}
          aria-label="Měsíční rozpočet posuvníkem"
        />
        <div className="row wrap" style={{ gap: 10, alignItems: "center" }}>
          <input
            id={`budget-amount-${clientId}`}
            className="input"
            type="number"
            min={0}
            max={10_000_000}
            step="0.01"
            value={amount}
            onChange={(e) => setAmount(Math.max(0, Number(e.target.value)))}
            style={{ width: 170 }}
          />
          <span className="hint">Kč — 0 znamená bez limitu. Přesnou částku lze napsat i nad rozsah posuvníku.</span>
        </div>
      </div>

      <div className="budget-toggle">
        <Switch
          checked={enabled}
          onChange={setEnabled}
          label="Pokračovat po vyčerpání měsíčního rozpočtu"
          hint={
            enabled
              ? "Asistent poběží dál. Spotřeba nad rozpočet se účtuje podle sazebníku a vede se odděleně."
              : "Po dosažení rozpočtu se asistent automaticky pozastaví a další účtovaná spotřeba se nepovolí."
          }
        />
        {enabled && (
          <button className="btn sm" onClick={onEditRates}>
            <SlidersHorizontal /> Sazebník nad rozpočet
          </button>
        )}
      </div>

      <div className="budget-post">
        <div>
          <div className="kpi-label">Spotřeba nad rozpočet (tento měsíc)</div>
          <div className={`budget-figure sm ${budget.postBudgetCzk > 0 ? "warn" : ""}`}>{czk2(budget.postBudgetCzk)}</div>
          <div className="cell-sub">
            {enabled
              ? "Účtuje se podle sazebníku níže a vede se odděleně od rozpočtu."
              : "Režim pokračování je vypnutý – nad rozpočet se neúčtuje."}
          </div>
        </div>
        <div>
          <div className="kpi-label">Dodatečné platby nad rozpočet</div>
          <div className="budget-figure sm">{czk2(budget.postBudgetPriceCzk)}</div>
          <div className="cell-sub">Součet toho, co se nad rámec rozpočtu vyčíslilo.</div>
        </div>
        <div className="cell-sub">
          {rates.length > 0
            ? rates
                .filter((r) => Number(r.rate_czk) > 0)
                .map((r) => `${r.service} ${num(r.rate_czk, 2)} Kč/${r.unit}`)
                .join(" · ")
            : "Sazby nejsou načtené."}
        </div>
      </div>

      {over && !enabled && (
        <p className="notice" style={{ margin: 0 }}>
          Rozpočet je vyčerpán a režim pokračování je vypnutý — asistent je pozastaven a nové účtované události
          server odmítne (HTTP 402).
        </p>
      )}

      <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
        {dirty && (
          <button
            className="btn"
            onClick={() => {
              setAmount(budget.budgetCzk);
              setEnabled(budget.postBudgetEnabled);
            }}
            disabled={busy}
          >
            Zahodit změny
          </button>
        )}
        <button className="btn primary" onClick={save} disabled={busy || !dirty}>
          {busy ? "Ukládám…" : "Uložit rozpočet"}
        </button>
      </div>
    </div>
  );
}

/* ------------------------------ sazebník modal ------------------------------ */

const RATE_LABELS: Record<string, string> = {
  vapi: "Vapi hovor",
  sms: "SMS",
  whatsapp: "WhatsApp",
  email: "E-mail",
  other: "Ostatní",
};

export function BudgetRatesModal({
  rates,
  onClose,
  onSaved,
}: {
  rates: { service: string; unit: string; rate_czk: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState<Record<string, number>>(
    Object.fromEntries(rates.map((r) => [r.service, Number(r.rate_czk)])),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api("/admin/budget-rates", {
        method: "PATCH",
        body: JSON.stringify({
          rates: Object.entries(form).map(([service, rate_czk]) => ({ service, rate_czk })),
        }),
      });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Uložení sazeb se nezdařilo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Sazebník nad rozpočet"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Zrušit</button>
          <button className="btn primary" onClick={save} disabled={busy}>
            {busy ? "Ukládám…" : "Uložit sazby"}
          </button>
        </>
      }
    >
      <div className="stack">
        {error && <div className="error-box">{error}</div>}
        <p className="notice" style={{ margin: 0 }}>
          Sazby platí pro všechny klienty s povoleným pokračováním po rozpočtu. Ukládají se do databáze
          (<span className="mono">budget_rates</span>), nikoliv do kódu.
        </p>
        <div className="form-grid">
          {rates.map((rate) => (
            <div className="field" key={rate.service}>
              <label>{RATE_LABELS[rate.service] ?? rate.service} (Kč / {rate.unit})</label>
              <input
                className="input"
                type="number"
                min={0}
                step="0.01"
                value={form[rate.service] ?? 0}
                onChange={(e) => setForm((prev) => ({ ...prev, [rate.service]: Number(e.target.value) }))}
              />
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}

/* ---------------------------- úprava asistenta ---------------------------- */

export function AssistantEditModal({
  assistant,
  onClose,
  onSaved,
}: {
  assistant: Assistant;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState({
    name: assistant.name,
    external_id: assistant.external_id,
    dashboard_url: assistant.dashboard_url ?? "",
    phone_number: assistant.phone_number,
    status: assistant.status,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (key: keyof typeof form, value: string) => setForm((prev) => ({ ...prev, [key]: value }));

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api(`/admin/assistants/${assistant.id}`, {
        method: "PATCH",
        body: JSON.stringify(form),
      });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Uložení asistenta se nezdařilo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Upravit asistenta"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Zrušit</button>
          <button className="btn primary" onClick={save} disabled={busy}>
            {busy ? "Ukládám…" : "Uložit"}
          </button>
        </>
      }
    >
      <div className="stack">
        {error && <div className="error-box">{error}</div>}
        <div className="form-grid">
          <div className="field">
            <label>Název asistenta</label>
            <input className="input" value={form.name} onChange={(e) => set("name", e.target.value)} />
          </div>
          <div className="field">
            <label>Telefonní číslo</label>
            <input className="input" value={form.phone_number} onChange={(e) => set("phone_number", e.target.value)} />
          </div>
          <div className="field">
            <label>Vapi Assistant ID</label>
            <input
              className="input mono"
              value={form.external_id}
              onChange={(e) => set("external_id", e.target.value)}
              placeholder="např. 6f1c…"
            />
            <span className="hint">Skutečné ID z Vapi. rBoard ho nikdy nevymýšlí.</span>
          </div>
          <div className="field">
            <label>Odkaz do Vapi dashboardu</label>
            <input
              className="input"
              value={form.dashboard_url}
              onChange={(e) => set("dashboard_url", e.target.value)}
              placeholder="https://dashboard.vapi.ai/assistants/…"
            />
            <span className="hint">Vložte skutečnou URL. Prázdné pole odkaz skryje.</span>
          </div>
          <div className="field">
            <label>Stav</label>
            <select className="select" value={form.status} onChange={(e) => set("status", e.target.value)}>
              <option value="active">Aktivní</option>
              <option value="paused">Pozastaven</option>
              <option value="inactive">Neaktivní</option>
              <option value="provisioning">Zřizuje se</option>
              <option value="error">Chyba</option>
            </select>
          </div>
        </div>
        {assistant.dashboard_url && (
          <a className="btn sm" href={assistant.dashboard_url} target="_blank" rel="noreferrer noopener" style={{ alignSelf: "flex-start" }}>
            <ExternalLink /> Otevřít ve Vapi
          </a>
        )}
      </div>
    </Modal>
  );
}

/* ------------------------- potvrzení stavu u Vapi ------------------------- */

/**
 * Rozdíl mezi „v rBoardu je nastaveno“ a „u Vapi to opravdu platí“.
 *
 * Interní `status` asistenta nikdy není důkaz o vzdáleném stavu. Potvrzený je
 * jen tehdy, když to potvrdí `applied_status` z ověření (nebo když asistent
 * nemá žádný otevřený požadavek). UI to musí ukázat, ne zamlčet.
 */
export function SyncBadge({
  assistant,
}: {
  assistant: {
    status?: string;
    sync_status?: string | null;
    desired_status?: string | null;
    applied_status?: string | null;
    sync_error?: string | null;
    sync_attempts?: number | null;
    verified_at?: string | null;
  };
}) {
  const desired = assistant.desired_status ?? null;
  const applied = assistant.applied_status ?? null;
  const sync = assistant.sync_status ?? null;
  const verifiedAt = assistant.verified_at
    ? new Date(assistant.verified_at).toLocaleString("cs-CZ", { dateStyle: "short", timeStyle: "short" })
    : null;

  // Bez záznamu ve outboxu se vzdálený stav nikdy neověřoval.
  if (!sync) {
    return (
      <span className="badge neutral" title="Stav u Vapi nebyl nikdy ověřen. rBoard zná jen svůj vlastní záznam.">
        neověřeno
      </span>
    );
  }

  if (sync === "confirmed") {
    return (
      <span className="badge ok" title={verifiedAt ? `Potvrzeno voláním Vapi ${verifiedAt}.` : undefined}>
        <span className="badge-dot" />
        {applied === "paused" ? "pozastaveno" : "aktivní"}
      </span>
    );
  }

  if (sync === "failed") {
    return (
      <span className="badge danger" title={assistant.sync_error ?? "Doručení do Vapi se nezdařilo."}>
        <span className="badge-dot" />
        chyba synchronizace
      </span>
    );
  }

  const waiting = Boolean(desired && applied && desired !== applied);
  return (
    <span
      className="badge warn"
      title={
        waiting
          ? "Změna je naplánovaná, ale u Vapi zatím není potvrzená."
          : "rBoard má vlastní záznam, ale Vapi ho nepotvrdilo. Nejde o ověřený stav."
      }
    >
      {waiting ? "čeká na Vapi" : "neověřeno"}
    </span>
  );
}
