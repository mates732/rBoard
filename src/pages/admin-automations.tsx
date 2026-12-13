import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Play, RefreshCw, RotateCw, Search, X } from "lucide-react";
import { api, dateTimeCz, useApi } from "../api";
import { Card, Empty, ErrorState, Kpi, PageHead, Toast } from "../components/ui";

/**
 * Administrace automatizací (Fáze 2D, zatím jen simulace).
 *
 * Obrazovka je záměrně střídmá: konfigurace workflow vlevo, historie spuštění
 * vpravo. Nikde netvrdí, že něco odešlo „do provozu“ – v této fázi vzniká
 * jen simulovaná interakce, kterou je vidět v Activity Center.
 */

type Workflow = {
  key: string;
  label: string;
  description: string;
  ready: boolean;
  action: string;
  trigger_types: string[];
  requires_template: boolean;
  enabled: boolean;
  configured: boolean;
  delay_seconds: number;
  template: string | null;
  assistant_id: string | null;
  max_attempts: number;
  updated_at: string | null;
  updated_by_name: string | null;
};

type Run = {
  id: string;
  workflow_key: string;
  workflow_label: string;
  status: string;
  trigger_type: string;
  attempts: number;
  max_attempts: number;
  run_at: string;
  created_at: string;
  finished_at: string | null;
  subject_phone: string | null;
  contact_name: string | null;
  reason: string | null;
  last_error: string | null;
  output_kind: string | null;
  output_id: string | null;
};

type Step = {
  seq: number;
  kind: string;
  status: string;
  detail: string | null;
  output_kind: string | null;
  output_id: string | null;
  created_at: string;
};

type Payload = {
  client: { id: string; company_name: string; phone: string | null };
  workflows: Workflow[];
  runs: Run[];
  stats: Record<string, number>;
  missedCalls: { id: string; caller_number: string; started_at: string; already_triggered: boolean }[];
  assistants: { id: string; name: string; phone_number: string | null }[];
};

const RUN_LABELS: Record<string, string> = {
  scheduled: "Naplánováno",
  running: "Běží",
  succeeded: "Hotovo",
  failed: "Selhalo",
  skipped: "Přeskočeno",
  cancelled: "Zrušeno",
};

const RUN_TONES: Record<string, string> = {
  scheduled: "info",
  running: "warn",
  succeeded: "ok",
  failed: "danger",
  skipped: "neutral",
  cancelled: "neutral",
};

/** Scénáře simulátorů. Slouží jen k ukázce chyby a opakování v demu. */
const SCENARIOS: Record<string, { value: string; label: string }[]> = {
  whatsapp: [
    { value: "", label: "Doručeno (výchozí)" },
    { value: "sent", label: "Odesláno" },
    { value: "failed", label: "Selhání" },
    { value: "pending", label: "Čeká na potvrzení" },
  ],
  outbound_call: [
    { value: "", label: "Dokončeno (výchozí)" },
    { value: "no_answer", label: "Bez odpovědi" },
    { value: "busy", label: "Obsazeno" },
    { value: "failed", label: "Selhání" },
  ],
};

const STEP_LABELS: Record<string, string> = {
  trigger: "Podnět",
  condition: "Podmínky",
  schedule: "Plán",
  action: "Akce",
  result: "Výsledek",
  retry: "Opakování",
  cancel: "Zrušení",
  skip: "Přeskočeno",
  error: "Chyba",
};

function delayLabel(seconds: number): string {
  if (seconds === 0) return "hned";
  if (seconds % 3600 === 0) return `${seconds / 3600} h`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

export function AdminAutomations() {
  const [params, setParams] = useSearchParams();
  const clients = useApi<{ clients: { id: string; company_name: string; data_origin: string }[] }>(
    "/admin/clients",
  );
  const clientId = params.get("clientId") ?? clients.data?.clients[0]?.id ?? "";
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ run: Run; steps: Step[] } | null>(null);
  const [phone, setPhone] = useState("");
  const [contactName, setContactName] = useState("");
  const [triggerKey, setTriggerKey] = useState("");
  const [purpose, setPurpose] = useState("");
  const [when, setWhen] = useState("");
  const [scenario, setScenario] = useState("");
  const [draft, setDraft] = useState<
    Record<string, { delay: string; template: string; assistant: string }>
  >({});

  const { data, loading, error, reload } = useApi<Payload>(
    clientId ? `/admin/automations?clientId=${clientId}` : null,
  );

  useEffect(() => {
    if (data) {
      const next: Record<string, { delay: string; template: string; assistant: string }> = {};
      for (const workflow of data.workflows) {
        next[workflow.key] = {
          delay: String(workflow.delay_seconds),
          template: workflow.template ?? "",
          assistant: workflow.assistant_id ?? "",
        };
      }
      setDraft(next);
    }
  }, [data]);

  async function toggle(workflow: Workflow, enabled: boolean) {
    const current = draft[workflow.key] ?? { delay: "", template: "", assistant: "" };
    await save(workflow, { ...current, enabled });
  }

  async function save(
    workflow: Workflow,
    input: { enabled: boolean; delay: string; template: string; assistant: string },
  ) {
    setBusy(workflow.key);
    try {
      await api(`/admin/automations/${workflow.key}?clientId=${clientId}`, {
        method: "PUT",
        body: JSON.stringify({
          enabled: input.enabled,
          delay_seconds: Number(input.delay) || 0,
          template: input.template.trim() || null,
          assistant_id: input.assistant || null,
          max_attempts: workflow.max_attempts,
        }),
      });
      setToast(`${workflow.label}: nastavení uloženo.`);
      reload();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Uložení selhalo.");
    } finally {
      setBusy(null);
    }
  }

  async function post(path: string, body?: unknown) {
    setBusy(path);
    try {
      const result = await api<{ run?: Run; steps?: Step[]; drain?: unknown }>(path, {
        method: "POST",
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (result?.run) setDetail({ run: result.run, steps: result.steps ?? [] });
      reload();
      return result;
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Akce selhala.");
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function openRun(runId: string) {
    try {
      const result = await api<{ run: Run; steps: Step[] }>(
        `/admin/automations/runs/${runId}?clientId=${clientId}`,
      );
      setDetail(result);
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Detail se nepodařilo načíst.");
    }
  }

  const readyWorkflows = (data?.workflows ?? []).filter((workflow) => workflow.ready);
  const ready =
    readyWorkflows.find((workflow) => workflow.key === triggerKey) ?? readyWorkflows[0] ?? null;
  const scenarios = ready ? (SCENARIOS[ready.action] ?? []) : [];

  return (
    <div className="stack">
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
      <PageHead
        title="Automatizace"
        lead="Simulované workflow nad hovory a SMS. Nic se neodesílá skutečnému poskytovateli a rozpočet se nemění."
        actions={
          <button
            className="btn"
            disabled={!clientId || busy !== null}
            onClick={() => void post("/admin/automations/scan", { clientId })}
          >
            <Search /> Prohledat hovory
          </button>
        }
      />

      <div className="row wrap" style={{ gap: 10 }}>
        <label className="field" style={{ minWidth: 280 }}>
          <span>Klient</span>
          <select
            value={clientId}
            onChange={(event) => {
              const next = new URLSearchParams(params);
              next.set("clientId", event.target.value);
              setParams(next);
            }}
          >
            {(clients.data?.clients ?? []).map((row) => (
              <option key={row.id} value={row.id}>
                {row.company_name}
              </option>
            ))}
          </select>
        </label>
        <span className="badge mock">jen simulace</span>
      </div>

      {!clientId && <Empty>Nejdřív vyberte klienta.</Empty>}
      {loading && <div className="skeleton" style={{ height: 200 }} />}
      {error && <ErrorState title="Automatizace se nepodařilo načíst" message={error} onRetry={reload} />}

      {data && (
        <>
          <div className="grid grid-4">
            <Kpi label="Naplánováno" value={data.stats.scheduled ?? 0} foot={<span>čeká na provedení</span>} />
            <Kpi label="Hotovo" value={data.stats.succeeded ?? 0} foot={<span>simulované výstupy</span>} />
            <Kpi label="Selhalo" value={data.stats.failed ?? 0} foot={<span>lze zkusit znovu</span>} />
            <Kpi label="Přeskočeno" value={data.stats.skipped ?? 0} foot={<span>podmínka neplatila</span>} />
          </div>

          <div className="grid grid-main">
            <Card title="Workflow" subtitle="Zapnutí funkce i workflow je nutné; samotné jedno nestačí">
              {data.workflows.map((workflow) => {
                const values = draft[workflow.key] ?? { delay: "", template: "" };
                return (
                  <div key={workflow.key} className="feature-row feature-block">
                    <div className="feature-text">
                      <strong className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                        {workflow.label}
                        {!workflow.ready && <span className="badge neutral">připravujeme</span>}
                        <span className={`badge ${workflow.enabled ? "ok" : "neutral"}`}>
                          {workflow.enabled ? "zapnuto" : "vypnuto"}
                        </span>
                      </strong>
                      <p>{workflow.description}</p>

                      <div className="row wrap" style={{ gap: 10, marginTop: 8 }}>
                        <label className="field" style={{ width: 140 }}>
                          <span>Prodleva (s)</span>
                          <input
                            type="number"
                            min={0}
                            max={604800}
                            value={values.delay}
                            onChange={(event) =>
                              setDraft((prev) => ({
                                ...prev,
                                [workflow.key]: { ...values, delay: event.target.value },
                              }))
                            }
                          />
                        </label>
                        <div className="field grow" style={{ minWidth: 220 }}>
                          <label htmlFor={`tpl-${workflow.key}`}>
                            Šablona {workflow.requires_template ? "(povinná)" : "(volitelná)"}
                          </label>
                          <input
                            id={`tpl-${workflow.key}`}
                            value={values.template}
                            placeholder="{jmeno} – ozýváme se k vašemu hovoru"
                            onChange={(event) =>
                              setDraft((prev) => ({
                                ...prev,
                                [workflow.key]: { ...values, template: event.target.value },
                              }))
                            }
                          />
                        </div>
                      </div>

                      {data.assistants.length > 0 && (
                        <label className="field grow" style={{ minWidth: 220, marginTop: 10 }}>
                          <span>Asistent (volitelné)</span>
                          <select
                            value={values.assistant}
                            onChange={(event) =>
                              setDraft((prev) => ({
                                ...prev,
                                [workflow.key]: { ...values, assistant: event.target.value },
                              }))
                            }
                          >
                            <option value="">Klientské číslo</option>
                            {data.assistants.map((assistant) => (
                              <option key={assistant.id} value={assistant.id}>
                                {assistant.name}
                                {assistant.phone_number ? ` · ${assistant.phone_number}` : ""}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}

                      <p className="cell-sub" style={{ marginTop: 8 }}>
                        Prodleva {delayLabel(Number(values.delay) || 0)} · max. {workflow.max_attempts} pokusy
                        {workflow.updated_at
                          ? ` · upraveno ${workflow.updated_by_name ?? "administrátorem"} ${dateTimeCz(workflow.updated_at)}`
                          : " · zatím nenastaveno"}
                      </p>

                      <div className="row" style={{ gap: 8, marginTop: 10 }}>
                        <button
                          className="btn sm primary"
                          disabled={busy === workflow.key}
                          onClick={() => void save(workflow, { ...values, enabled: true })}
                        >
                          Uložit
                        </button>
                        <button
                          className="btn sm"
                          disabled={busy === workflow.key || !workflow.enabled}
                          onClick={() => void toggle(workflow, !workflow.enabled)}
                        >
                          {workflow.enabled ? "Vypnout" : "Zapnout"}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </Card>

            <div className="stack">
              <Card title="Ruční podnět" subtitle="Vyzkoušejte workflow bez čekání na nový hovor">
                {ready ? (
                  <div className="stack" style={{ gap: 10 }}>
                    {readyWorkflows.length > 1 && (
                      <label className="field">
                        <span>Workflow</span>
                        <select
                          value={ready.key}
                          onChange={(event) => {
                            setTriggerKey(event.target.value);
                            setScenario("");
                          }}
                        >
                          {readyWorkflows.map((workflow) => (
                            <option key={workflow.key} value={workflow.key}>
                              {workflow.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    <label className="field">
                      <span>Telefonní číslo</span>
                      <input
                        value={phone}
                        placeholder="+420777123456"
                        onChange={(event) => setPhone(event.target.value)}
                      />
                    </label>

                    {ready.action !== "outbound_call" && (
                      <label className="field">
                        <span>Jméno kontaktu (volitelné)</span>
                        <input
                          value={contactName}
                          placeholder="Jana Nováková"
                          onChange={(event) => setContactName(event.target.value)}
                        />
                      </label>
                    )}

                    {ready.action === "outbound_call" && (
                      <>
                        <label className="field">
                          <span>Účel hovoru</span>
                          <input
                            value={purpose}
                            placeholder="Připomínka schůzky"
                            onChange={(event) => setPurpose(event.target.value)}
                          />
                        </label>
                        <label className="field">
                          <span>Termín hovoru (nepovinný)</span>
                          <input
                            type="datetime-local"
                            value={when}
                            onChange={(event) => setWhen(event.target.value)}
                          />
                        </label>
                        {when && (
                          <p className="cell-sub">
                            Do termínu jde spuštění zrušit v detailu. Hovor se uskuteční jen
                            v simulaci.
                          </p>
                        )}
                      </>
                    )}

                    {scenarios.length > 0 && (
                      <label className="field">
                        <span>Simulační scénář</span>
                        <select value={scenario} onChange={(event) => setScenario(event.target.value)}>
                          {scenarios.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    <button
                      className="btn primary"
                      disabled={!phone.trim() || busy !== null}
                      onClick={() =>
                        void post("/admin/automations/trigger", {
                          clientId,
                          key: ready.key,
                          phone: phone.trim(),
                          contactName: contactName.trim() || undefined,
                          purpose: purpose.trim() || undefined,
                          when: when ? new Date(when).toISOString() : undefined,
                          scenario: scenario || undefined,
                          runNow: !when,
                        })
                      }
                    >
                      <Play /> {when ? "Naplánovat" : "Spustit hned"}
                    </button>

                    {ready.trigger_types.includes("call.missed") && data.missedCalls.length > 0 && (
                      <div className="stack" style={{ gap: 6 }}>
                        <p className="cell-sub">Nebo navázat na nedovolaný hovor:</p>
                        {data.missedCalls.map((call) => (
                          <button
                            key={call.id}
                            className="btn sm"
                            disabled={call.already_triggered || busy !== null}
                            onClick={() =>
                              void post("/admin/automations/trigger", {
                                clientId,
                                key: ready.key,
                                sourceCallId: call.id,
                                runNow: true,
                              })
                            }
                          >
                            {call.caller_number} · {dateTimeCz(call.started_at)}
                            {call.already_triggered ? " · už má follow-up" : ""}
                          </button>
                        ))}
                      </div>
                    )}
                    {ready.action === "outbound_call" ? (
                      <p className="cell-sub">
                        Hovor vytvoří požadavek v simulátoru odchozích hovorů. Žádné skutečné
                        volání neproběhne a rozpočet se nemění.
                      </p>
                    ) : (
                      <p className="cell-sub">
                        Vznikne právě jedna simulační zpráva; Activity Center ji ukáže jednou.
                      </p>
                    )}
                  </div>
                ) : (
                  <Empty>Žádné workflow není v této etapě spustitelné.</Empty>
                )}
              </Card>

              <Card title="Detail spuštění" subtitle={detail ? RUN_LABELS[detail.run.status] : "Vyberte spuštění"}>
                {!detail ? (
                  <Empty>Klikněte na řádek v historii.</Empty>
                ) : (
                  <div className="stack" style={{ gap: 10 }}>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <span className={`badge ${RUN_TONES[detail.run.status] ?? "neutral"}`}>
                        {RUN_LABELS[detail.run.status] ?? detail.run.status}
                      </span>
                      <span className="badge neutral">{detail.run.workflow_label}</span>
                      <span className="badge neutral">{detail.run.trigger_type}</span>
                    </div>
                    <p className="cell-sub">
                      {detail.run.subject_phone ?? "bez čísla"} · pokus {detail.run.attempts}/
                      {detail.run.max_attempts}
                      {detail.run.reason ? ` · ${detail.run.reason}` : ""}
                    </p>
                    {detail.run.last_error && <p className="cell-sub">{detail.run.last_error}</p>}
                    <ol className="stack" style={{ gap: 8, paddingLeft: 0, listStyle: "none" }}>
                      {detail.steps.map((step) => (
                        <li key={step.seq} className="row" style={{ gap: 8, alignItems: "flex-start" }}>
                          <span className={`badge ${step.status === "failed" ? "danger" : step.status === "skipped" ? "neutral" : "ok"}`}>
                            {STEP_LABELS[step.kind] ?? step.kind}
                          </span>
                          <span className="cell-sub" style={{ flex: 1 }}>
                            {step.detail}
                            {step.output_id && (
                              <span className="badge mock" style={{ marginLeft: 6 }}>
                                {step.output_kind}
                              </span>
                            )}
                          </span>
                        </li>
                      ))}
                    </ol>
                    <div className="row wrap" style={{ gap: 8 }}>
                      {detail.run.status === "scheduled" && (
                        <>
                          <button
                            className="btn sm"
                            onClick={() => void post(`/admin/automations/runs/${detail.run.id}/run-now?clientId=${clientId}`)}
                          >
                            <Play /> Spustit hned
                          </button>
                          <button
                            className="btn sm"
                            onClick={() => void post(`/admin/automations/runs/${detail.run.id}/cancel?clientId=${clientId}`)}
                          >
                            <X /> Zrušit
                          </button>
                        </>
                      )}
                      {detail.run.status === "failed" && (
                        <button
                          className="btn sm"
                          onClick={() => void post(`/admin/automations/runs/${detail.run.id}/retry?clientId=${clientId}`)}
                        >
                          <RotateCw /> Zkusit znovu
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </Card>
            </div>
          </div>

          <Card
            title="Historie spuštění"
            subtitle={`${data.runs.length} posledních`}
            actions={
              <button className="btn sm" onClick={reload}>
                <RefreshCw /> Obnovit
              </button>
            }
            flush
          >
            {data.runs.length === 0 ? (
              <div style={{ padding: 16 }}>
                <Empty>Zatím žádná spuštění. Použijte ruční podnět nebo prohledejte hovory.</Empty>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Workflow</th>
                      <th>Stav</th>
                      <th>Kontakt</th>
                      <th>Vytvořeno</th>
                      <th>Výstup</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.runs.map((run) => (
                      <tr
                        key={run.id}
                        onClick={() => void openRun(run.id)}
                        style={{ cursor: "pointer" }}
                      >
                        <td>{run.workflow_label}</td>
                        <td>
                          <span className={`badge ${RUN_TONES[run.status] ?? "neutral"}`}>
                            {RUN_LABELS[run.status] ?? run.status}
                          </span>
                        </td>
                        <td className="cell-sub">{run.subject_phone ?? "—"}</td>
                        <td className="cell-sub">{dateTimeCz(run.created_at)}</td>
                        <td className="cell-sub">{run.output_kind ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
