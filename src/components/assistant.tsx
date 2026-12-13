import { useState } from "react";
import { ExternalLink, ShieldQuestion } from "lucide-react";
import { api, type Assistant } from "../api";
import { Modal } from "./ui";
import { Switch } from "./budget";

/**
 * Založení asistenta v rBoardu.
 *
 * Co tento formulář dělá a co ne – záměrně:
 *   * Uloží do rBoardu skutečné Vapi Assistant ID, které už u poskytovatele
 *     existuje. rBoard asistenta ve Vapi nevytváří: neznal by prompt, hlas ani
 *     číslo a „vytvoření“ by bylo jen předstírané.
 *   * Vzdálený stav se zakládá jako neověřený. Dokud ho worker nepotvrdí
 *     voláním Vapi, UI to tak i zobrazuje.
 *   * Tlačítko „Ověřit proti Vapi“ je jen informativní: server bez
 *     `VAPI_API_KEY` žádné volání neprovede a nikdy netvrdí úspěch.
 */
export function AssistantCreateModal({
  clientId,
  clientName,
  onClose,
  onCreated,
}: {
  clientId: string;
  clientName?: string;
  onClose: () => void;
  onCreated: (assistant: Assistant) => void;
}) {
  const [form, setForm] = useState({
    name: "",
    phone_number: "",
    external_id: "",
    phone_number_id: "",
    dashboard_url: "",
  });
  const [markMock, setMarkMock] = useState(false);
  const [verify, setVerify] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = (key: keyof typeof form, value: string) => setForm((prev) => ({ ...prev, [key]: value }));

  const problems: string[] = [];
  if (form.name.trim().length < 2) problems.push("Název asistenta");
  if (form.phone_number.trim().length < 5) problems.push("Telefonní číslo");
  if (form.external_id.trim().length < 3) problems.push("Vapi Assistant ID");
  if (form.dashboard_url && !/^https:\/\//i.test(form.dashboard_url.trim())) {
    problems.push("Odkaz musí začínat https://");
  }
  const ready = problems.length === 0;

  async function save() {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ assistant: Assistant }>("/admin/assistants", {
        method: "POST",
        body: JSON.stringify({
          client_id: clientId,
          name: form.name.trim(),
          phone_number: form.phone_number.trim(),
          external_id: form.external_id.trim(),
          ...(form.phone_number_id.trim() ? { phone_number_id: form.phone_number_id.trim() } : {}),
          ...(form.dashboard_url.trim() ? { dashboard_url: form.dashboard_url.trim() } : {}),
          data_origin: markMock ? "mock" : "production",
        }),
      });
      onCreated(result.assistant);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Asistenta se nepodařilo založit.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Přidat asistenta"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Zrušit</button>
          <button className="btn primary" onClick={save} disabled={busy || !ready}>
            {busy ? "Zakládám…" : "Založit asistenta"}
          </button>
        </>
      }
    >
      <div className="stack" style={{ gap: 14 }}>
        {error && <div className="error-box">{error}</div>}

        <p className="notice" style={{ margin: 0 }}>
          rBoard asistenta u Vapi <strong>nevytváří</strong> – jen si ho vede. Vytvořte ho ve Vapi a sem vložte
          jeho skutečné ID a číslo. {clientName ? <>Zakládá se pro <strong>{clientName}</strong>.</> : null}
        </p>

        <div className="form-grid">
          <div className="field">
            <label>Název v rBoardu</label>
            <input className="input" value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="Recepce – Praha" />
          </div>
          <div className="field">
            <label>Telefonní číslo</label>
            <input className="input mono" value={form.phone_number} onChange={(e) => set("phone_number", e.target.value)} placeholder="+420 777 123 456" />
          </div>
          <div className="field">
            <label>Vapi Assistant ID</label>
            <input
              className="input mono"
              value={form.external_id}
              onChange={(e) => set("external_id", e.target.value)}
              placeholder="např. 6f1c9a2e-…"
            />
            <span className="hint">Povinné. Musí to být ID, které opravdu existuje u Vapi.</span>
          </div>
          <div className="field">
            <label>Vapi Phone Number ID <span className="hint">(nepovinné)</span></label>
            <input
              className="input mono"
              value={form.phone_number_id}
              onChange={(e) => set("phone_number_id", e.target.value)}
              placeholder="ID čísla, pokud ho znáte"
            />
            <span className="hint">Bez něj se číslo hledá podle Assistant ID v seznamu čísel Vapi.</span>
          </div>
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label>Odkaz do Vapi dashboardu <span className="hint">(nepovinné)</span></label>
            <input
              className="input"
              value={form.dashboard_url}
              onChange={(e) => set("dashboard_url", e.target.value)}
              placeholder="https://dashboard.vapi.ai/assistants/…"
            />
            <span className="hint">Vkládá se skutečná URL. rBoard ji nikdy nevymýšlí.</span>
          </div>
        </div>

        <Switch
          checked={markMock}
          onChange={setMarkMock}
          label="Jde o ukázková data (demo)"
          hint="Demo záznamy jsou v UI označené. Pro skutečného klienta nechte vypnuto."
        />

        <Switch
          checked={verify}
          onChange={setVerify}
          label="Ověřit stav proti Vapi po založení"
          hint="Vyžaduje VAPI_API_KEY na serveru. Bez klíče se stav uloží jako neověřený, ne jako úspěch."
        />

        {/* Souhrn před uložením – přesně to, co půjde na server. */}
        <div className="budget-post" style={{ borderTop: "1px solid var(--line)", paddingTop: 10 }}>
          <div>
            <div className="kpi-label">Asistent</div>
            <div style={{ fontWeight: 560 }}>{form.name.trim() || "—"}</div>
            <div className="cell-sub mono">{form.external_id.trim() || "chybí Vapi ID"}</div>
          </div>
          <div>
            <div className="kpi-label">Číslo</div>
            <div className="mono">{form.phone_number.trim() || "—"}</div>
            <div className="cell-sub">{markMock ? "demo data" : "produkční záznam"}</div>
          </div>
          <div className="cell-sub">
            <ShieldQuestion size={13} style={{ verticalAlign: "-2px", marginRight: 4 }} />
            {verify
              ? "Po založení se zkusí ověření; výsledek se zobrazí jako potvrzený, nebo neověřený."
              : "Stav zůstane neověřený, dokud ho neověří worker nebo vy tlačítkem Ověřit."}
          </div>
        </div>

        {!ready && (
          <p className="hint" style={{ margin: 0 }}>
            Chybí nebo je neplatné: {problems.join(", ")}.
          </p>
        )}
        {form.dashboard_url && (
          <a className="btn sm" href={form.dashboard_url} target="_blank" rel="noreferrer noopener" style={{ alignSelf: "flex-start" }}>
            <ExternalLink /> Zkontrolovat odkaz
          </a>
        )}
      </div>
    </Modal>
  );
}
