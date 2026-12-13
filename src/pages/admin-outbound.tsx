import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  PhoneOutgoing,
  Play,
  Plus,
  RotateCw,
  Search,
  X,
} from "lucide-react";
import { api, dateTimeCz, duration, idempotencyKey, useApi } from "../api";
import { Card, Empty, ErrorState, Modal, PageHead, Toast } from "../components/ui";
import { OutboundStatusBadge, OutboundTimeline, SimulatedTag } from "../components/outbound";
import {
  OUTBOUND_SCENARIOS,
  OUTBOUND_STATUS_LABELS,
  formatOutboundPhone,
  localDateTimeValue,
  nextOutboundStepLabel,
  type OutboundCall,
  type OutboundEvent,
} from "../outbound";

/**
 * Administrátorský simulátor odchozích hovorů.
 *
 * Záměrně oddělený od portálu: klient zakládá požadavky, administrátor
 * posouvá simulaci, zkouší zrušení a opakování a vidí historii stavů.
 * Obrazovka nikdy nevolá poskytovatele – server má jen deterministický
 * simulátor a v produkci by simulaci odmítl.
 *
 * Filtry klienta, asistenta, stavu a data se posílají serveru, takže
 * stránkování a součty sedí i při větším množství hovorů.
 */

type ClientOption = {
  id: string;
  company_name: string;
  data_origin: string;
  voice_service: boolean;
};

type AssistantOption = {
  id: string;
  name: string;
  client_id: string;
};

type AdminList = {
  calls: OutboundCall[];
  total: number;
  page: number;
  limit: number;
  pageCount: number;
  clients: ClientOption[];
  assistants: AssistantOption[];
  filters: {
    client: string | null;
    status: string | null;
    q: string;
    assistant: string | null;
    from: string | null;
    to: string | null;
  };
};

type AdminDetail = {
  call: OutboundCall;
  events: OutboundEvent[];
};

const SCENARIO_LABELS = Object.fromEntries(
  OUTBOUND_SCENARIOS.map(([value, label]) => [value, label]),
) as Record<string, string>;

function durationLabel(call: OutboundCall): string {
  if (!call.duration_seconds) return "—";
  return duration(call.duration_seconds);
}

export function AdminOutbound() {
  const [client, setClient] = useState("");
  const [assistant, setAssistant] = useState("");
  const [status, setStatus] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [formClientId, setFormClientId] = useState("");
  const [formAssistantId, setFormAssistantId] = useState("");
  const [phone, setPhone] = useState("");
  const [contactName, setContactName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [scenario, setScenario] = useState<string>("completed");
  const [schedule, setSchedule] = useState(false);
  const [scheduledFor, setScheduledFor] = useState("");

  const path = useMemo(() => {
    const query = new URLSearchParams();
    if (client) query.set("client", client);
    if (assistant) query.set("assistant", assistant);
    if (status) query.set("status", status);
    if (from) query.set("from", from);
    if (to) query.set("to", to);
    if (q) query.set("q", q);
    query.set("page", String(page));
    return `/admin/outbound-calls?${query.toString()}`;
  }, [client, assistant, status, from, to, q, page]);

  const list = useApi<AdminList>(path);
  const detail = useApi<AdminDetail>(
    selectedId ? `/admin/outbound-calls/${selectedId}` : null,
  );

  const eligibleClients = useMemo(
    () =>
      (list.data?.clients ?? []).filter(
        (item) => item.data_origin === "mock" && item.voice_service,
      ),
    [list.data],
  );
  const formAssistants = useMemo(
    () =>
      (list.data?.assistants ?? []).filter((item) => item.client_id === formClientId),
    [list.data, formClientId],
  );
  const filterAssistants = useMemo(
    () =>
      (list.data?.assistants ?? []).filter((item) => !client || item.client_id === client),
    [list.data, client],
  );

  const detailData =
    detail.data && (!selectedId || detail.data.call.id === selectedId) ? detail.data : null;

  useEffect(() => {
    // Předvyplníme prvního způsobilého klienta, ať formulář není prázdný.
    if (!formClientId && eligibleClients.length) {
      setFormClientId(eligibleClients[0].id);
    }
  }, [eligibleClients, formClientId]);

  useEffect(() => {
    // Asistent musí patřit vybranému klientovi; jinak výběr vyčistíme.
    if (formAssistantId && !formAssistants.some((item) => item.id === formAssistantId)) {
      setFormAssistantId("");
    }
  }, [formAssistants, formAssistantId]);

  useEffect(() => {
    setConfirmCancel(false);
  }, [selectedId]);

  function resetFilters() {
    setClient("");
    setAssistant("");
    setStatus("");
    setFrom("");
    setTo("");
    setSearch("");
    setQ("");
    setPage(1);
  }

  const filtersActive = Boolean(client || assistant || status || from || to || q);

  async function refresh() {
    await Promise.all([list.reload(), detail.reload()]);
  }

  async function advance(id: string) {
    setBusy(true);
    try {
      const result = await api<{ call: OutboundCall }>(`/admin/outbound-calls/${id}/advance`, {
        method: "POST",
      });
      setToast(`Simulace posunuta: ${OUTBOUND_STATUS_LABELS[result.call.status] ?? result.call.status}.`);
      await refresh();
    } catch (error) {
      // 409 (koncový stav / ztracený souběh) je očekávaná odpověď, ne úspěch.
      setToast(error instanceof Error ? error.message : "Simulaci se nepodařilo posunout.");
    } finally {
      setBusy(false);
    }
  }

  async function cancelCall() {
    if (!selectedId) return;
    setBusy(true);
    try {
      await api(`/admin/outbound-calls/${selectedId}/cancel`, { method: "POST" });
      setToast("Hovor byl v simulaci zrušen.");
      setConfirmCancel(false);
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Hovor se nepodařilo zrušit.");
    } finally {
      setBusy(false);
    }
  }

  async function retryCall() {
    if (!selectedId) return;
    setBusy(true);
    try {
      const result = await api<{ call: OutboundCall }>(`/admin/outbound-calls/${selectedId}/retry`, {
        method: "POST",
      });
      setToast(`Hovor vrácen do fronty (pokus ${result.call.attempts + 1}).`);
      await refresh();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Opakování se nepodařilo.");
    } finally {
      setBusy(false);
    }
  }

  async function createCall(event: React.FormEvent) {
    event.preventDefault();
    setFormError(null);

    if (!formClientId) {
      setFormError("Vyberte klienta, pro kterého chcete simulaci vytvořit.");
      return;
    }
    const cleaned = phone.replace(/[\s()/-]/g, "");
    if (!/^\+?\d{6,18}$/.test(cleaned)) {
      setFormError("Zadejte platné telefonní číslo – 6 až 18 číslic, případně s předvolbou +.");
      return;
    }
    if (purpose.trim().length < 3) {
      setFormError("Účel hovoru musí mít alespoň 3 znaky.");
      return;
    }
    if (contactName.trim().length > 120) {
      setFormError("Jméno kontaktu může mít nejvýš 120 znaků.");
      return;
    }

    let scheduledIso: string | null = null;
    if (schedule) {
      if (!scheduledFor) {
        setFormError("Vyberte datum a čas naplánování.");
        return;
      }
      const when = new Date(scheduledFor);
      if (Number.isNaN(when.getTime()) || when.getTime() <= Date.now()) {
        setFormError("Naplánování musí být v budoucnosti.");
        return;
      }
      scheduledIso = when.toISOString();
    }

    setBusy(true);
    try {
      const result = await api<{ call: OutboundCall; duplicate: boolean }>("/admin/outbound-calls", {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey() },
        body: JSON.stringify({
          clientId: formClientId,
          assistantId: formAssistantId || null,
          recipientPhone: phone,
          contactName: contactName.trim() || null,
          purpose: purpose.trim(),
          scenario,
          scheduledFor: scheduledIso,
        }),
      });
      setToast(
        result.duplicate
          ? "Stejná simulace už existuje – duplicita nevznikla."
          : `Simulovaný požadavek vytvořen (${SCENARIO_LABELS[scenario] ?? scenario}).`,
      );
      setPhone("");
      setContactName("");
      setPurpose("");
      setSchedule(false);
      setScheduledFor("");
      await list.reload();
      setSelectedId(result.call.id);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Simulaci se nepodařilo vytvořit.");
    } finally {
      setBusy(false);
    }
  }

  const minSchedule = localDateTimeValue(new Date(Date.now() + 5 * 60 * 1000));

  return (
    <div className="stack" style={{ gap: 18 }}>
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}

      <PageHead
        title="Odchozí hovory – simulátor"
        lead="Testovací prostředí pro požadavky na hovor. Jen demo klienti, žádné reálné volání."
        actions={
          filtersActive ? (
            <button className="btn sm" onClick={resetFilters}>
              Zrušit filtry
            </button>
          ) : undefined
        }
      />

      <div className="alert warn" role="status">
        <AlertTriangle size={15} />
        <div className="alert-body">
          <strong>Simulátor, ne provoz.</strong> Hovory se posouvají po jednom kroku
          a nikam se nevolá. Každý záznam je označený jako <SimulatedTag /> a nic
          se neúčtuje do rozpočtu klienta.
        </div>
      </div>

      <Card title="Filtry">
        <div className="form-grid">
          <div className="field">
            <label htmlFor="oc-admin-client">Klient</label>
            <select
              id="oc-admin-client"
              className="select"
              value={client}
              onChange={(event) => {
                setClient(event.target.value);
                setAssistant("");
                setPage(1);
              }}
            >
              <option value="">Všichni klienti</option>
              {(list.data?.clients ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.company_name}
                  {item.data_origin !== "mock" || !item.voice_service ? " (bez simulace)" : ""}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="oc-admin-assistant">Asistent</label>
            <select
              id="oc-admin-assistant"
              className="select"
              value={assistant}
              onChange={(event) => {
                setAssistant(event.target.value);
                setPage(1);
              }}
              disabled={filterAssistants.length === 0}
            >
              <option value="">Všichni asistenti</option>
              {filterAssistants.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="oc-admin-status">Stav</label>
            <select
              id="oc-admin-status"
              className="select"
              value={status}
              onChange={(event) => {
                setStatus(event.target.value);
                setPage(1);
              }}
            >
              <option value="">Všechny stavy</option>
              {Object.entries(OUTBOUND_STATUS_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="oc-admin-search">Hledat</label>
            <form
              className="search"
              onSubmit={(event) => {
                event.preventDefault();
                setQ(search.trim());
                setPage(1);
              }}
            >
              <Search />
              <input
                id="oc-admin-search"
                className="input"
                placeholder="Jméno nebo číslo"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </form>
          </div>

          <div className="field">
            <label htmlFor="oc-admin-from">Vytvořeno od</label>
            <input
              id="oc-admin-from"
              className="input"
              type="date"
              value={from}
              max={to || undefined}
              onChange={(event) => {
                setFrom(event.target.value);
                setPage(1);
              }}
            />
          </div>

          <div className="field">
            <label htmlFor="oc-admin-to">Vytvořeno do</label>
            <input
              id="oc-admin-to"
              className="input"
              type="date"
              value={to}
              min={from || undefined}
              onChange={(event) => {
                setTo(event.target.value);
                setPage(1);
              }}
            />
          </div>
        </div>
      </Card>

      {/* Simulátor má sedm sloupců. Na notebooku (do 1440 px) se formulář
          pod seznam postaví, jinak by tabulka musela posouvat a tlačítko
          Detail by zůstalo mimo viditelnou část. */}
      <div className="grid grid-main oc-form-layout">
        <div className="stack">
          <Card
            title="Požadavky a simulované hovory"
            subtitle={
              list.data
                ? `${list.data.total} ${list.data.total === 1 ? "záznam" : list.data.total < 5 ? "záznamy" : "záznamů"}`
                : undefined
            }
            flush
          >
            {list.loading && !list.data && (
              <div className="skeleton" style={{ height: 240, margin: 18 }} />
            )}
            {!list.loading && list.error && (
              <div style={{ padding: 18 }}>
                <ErrorState
                  title="Simulace se nepodařilo načíst"
                  message={list.error}
                  onRetry={() => void list.reload()}
                />
              </div>
            )}
            {!list.loading && !list.error && list.data && list.data.calls.length === 0 && (
              <Empty>
                {filtersActive
                  ? "Pro zvolené filtry se nic nenašlo. Zkuste jiné datum nebo zrušte filtry."
                  : "Zatím žádné požadavky. Vytvořte první simulaci vpravo."}
              </Empty>
            )}
            {!list.loading && !list.error && list.data && list.data.calls.length > 0 && (
              <div className="table-wrap">
                <table className="oc-table oc-table-admin">
                  <thead>
                    <tr>
                      <th>Vytvořeno</th>
                      <th>Klient</th>
                      <th>Příjemce</th>
                      <th>Asistent</th>
                      <th>Stav</th>
                      <th className="num">Délka</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {list.data.calls.map((call) => {
                      const nextLabel = nextOutboundStepLabel(call.status);
                      return (
                        <tr key={call.id}>
                          <td>
                            <div>{dateTimeCz(call.created_at)}</div>
                            <div className="cell-sub">
                              {call.scheduled_for
                                ? `Naplánováno na ${dateTimeCz(call.scheduled_for)}`
                                : call.attempts > 0
                                  ? `Pokus ${call.attempts + 1}`
                                  : "Hned"}
                            </div>
                          </td>
                          <td>
                            <div className="oc-client-cell">{call.client_name ?? "—"}</div>
                          </td>
                          <td>
                            <div>{call.contact_name || "Bez jména"}</div>
                            <div className="cell-sub mono">{formatOutboundPhone(call.recipient_phone)}</div>
                          </td>
                          <td>{call.assistant_name || "Nepřiřazený"}</td>
                          <td>
                            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                              <OutboundStatusBadge status={call.status} />
                              {call.simulated && <SimulatedTag />}
                            </div>
                          </td>
                          <td className="num">{durationLabel(call)}</td>
                          <td className="num">
                            <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
                              {nextLabel && (
                                <button
                                  className="btn sm"
                                  disabled={busy}
                                  onClick={() => void advance(call.id)}
                                  title={nextLabel}
                                >
                                  <Play size={12} /> Posunout
                                </button>
                              )}
                              <button className="btn sm" onClick={() => setSelectedId(call.id)}>
                                Detail
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {list.data && list.data.pageCount > 1 && (
            <div className="between">
              <span className="cell-sub">
                Strana {list.data.page} z {list.data.pageCount}
              </span>
              <div className="row" style={{ gap: 8 }}>
                <button
                  className="btn sm"
                  disabled={list.data.page <= 1}
                  onClick={() => setPage((current) => Math.max(1, current - 1))}
                >
                  <ChevronLeft size={14} /> Předchozí
                </button>
                <button
                  className="btn sm"
                  disabled={list.data.page >= list.data.pageCount}
                  onClick={() => setPage((current) => current + 1)}
                >
                  Další <ChevronRight size={14} />
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="stack">
          <Card title="Nová simulace" subtitle="Vyberte scénář – výsledek je deterministický">
            <form className="stack" style={{ gap: 12 }} onSubmit={createCall}>
              <div className="field">
                <label htmlFor="oc-new-client">Klient</label>
                <select
                  id="oc-new-client"
                  className="select"
                  value={formClientId}
                  onChange={(event) => setFormClientId(event.target.value)}
                  required
                >
                  <option value="">Vyberte klienta</option>
                  {eligibleClients.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.company_name}
                    </option>
                  ))}
                </select>
                <span className="hint">
                  {eligibleClients.length
                    ? "Jen demo klient se zapnutou hlasovou službou."
                    : "Žádný demo klient s hlasovou službou. Simulátor teď nemá komu volat."}
                </span>
              </div>

              <div className="field">
                <label htmlFor="oc-new-assistant">Asistent</label>
                <select
                  id="oc-new-assistant"
                  className="select"
                  value={formAssistantId}
                  onChange={(event) => setFormAssistantId(event.target.value)}
                  disabled={!formAssistants.length}
                >
                  <option value="">Bez asistenta</option>
                  {formAssistants.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label htmlFor="oc-new-phone">Telefon příjemce</label>
                <input
                  id="oc-new-phone"
                  className="input"
                  inputMode="tel"
                  placeholder="+420 605 118 447"
                  value={phone}
                  onChange={(event) => setPhone(event.target.value)}
                  required
                />
              </div>

              <div className="field">
                <label htmlFor="oc-new-contact">Jméno kontaktu (nepovinné)</label>
                <input
                  id="oc-new-contact"
                  className="input"
                  maxLength={120}
                  placeholder="Petra Svobodová"
                  value={contactName}
                  onChange={(event) => setContactName(event.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="oc-new-purpose">Účel hovoru</label>
                <textarea
                  id="oc-new-purpose"
                  className="textarea"
                  rows={3}
                  maxLength={500}
                  placeholder="Ověření simulace potvrzení rezervace."
                  value={purpose}
                  onChange={(event) => setPurpose(event.target.value)}
                  required
                />
                <span className="hint">{purpose.length} / 500 znaků</span>
              </div>

              <div className="field">
                <label htmlFor="oc-new-scenario">Scénář simulace</label>
                <select
                  id="oc-new-scenario"
                  className="select"
                  value={scenario}
                  onChange={(event) => setScenario(event.target.value)}
                >
                  {OUTBOUND_SCENARIOS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
                <span className="hint">
                  {OUTBOUND_SCENARIOS.find(([value]) => value === scenario)?.[2] ??
                    "Výsledek určí scénář, ne náhoda."}
                </span>
              </div>

              <div className="field">
                <label className="row" style={{ gap: 8, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={schedule}
                    onChange={(event) => setSchedule(event.target.checked)}
                  />
                  <span>Naplánovat na později</span>
                </label>
                {schedule && (
                  <input
                    className="input"
                    type="datetime-local"
                    aria-label="Datum a čas naplánování"
                    value={scheduledFor}
                    min={minSchedule}
                    onChange={(event) => setScheduledFor(event.target.value)}
                  />
                )}
              </div>

              {formError && (
                <div className="alert danger" role="alert">
                  <AlertTriangle size={15} />
                  <div className="alert-body">{formError}</div>
                </div>
              )}

              <button
                className="btn primary"
                type="submit"
                disabled={busy || !eligibleClients.length}
              >
                <Plus size={15} /> {busy ? "Vytvářím…" : "Vytvořit simulaci"}
              </button>
            </form>
          </Card>

          <Card title="Co simulátor umí" flush>
            <div style={{ padding: "14px 18px", fontSize: 12.5, color: "var(--muted)", lineHeight: 1.65 }}>
              <p style={{ margin: 0 }}>
                <PhoneOutgoing size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                Jeden krok = jeden přechod. Zrušení je možné do konce hovoru,
                opakování po nezvednutí, obsazení nebo chybě – nejvýš třikrát.
                Stejný scénář a hovor dají vždy stejnou délku i výsledek.
              </p>
            </div>
          </Card>
        </div>
      </div>

      {selectedId && (
        <Modal
          title="Detail simulace"
          onClose={() => setSelectedId(null)}
          footer={
            confirmCancel ? (
              <div className="between" style={{ width: "100%", gap: 12 }}>
                <span className="cell-sub" style={{ margin: 0 }}>
                  Opravdu hovor zrušit? Akce je nevratná.
                </span>
                <div className="row" style={{ gap: 8 }}>
                  <button className="btn sm" onClick={() => setConfirmCancel(false)} disabled={busy}>
                    Zpět
                  </button>
                  <button className="btn sm danger" onClick={() => void cancelCall()} disabled={busy}>
                    <X size={13} /> {busy ? "Ruším…" : "Ano, zrušit"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="between" style={{ width: "100%", gap: 12 }}>
                <span className="cell-sub" style={{ margin: 0 }}>
                  <SimulatedTag /> Bez reálného volání
                </span>
                <div className="row" style={{ gap: 8 }}>
                  {detailData && nextOutboundStepLabel(detailData.call.status) && (
                    <button
                      className="btn sm primary"
                      onClick={() => void advance(detailData.call.id)}
                      disabled={busy}
                    >
                      <Play size={13} /> {nextOutboundStepLabel(detailData.call.status)}
                    </button>
                  )}
                  {detailData?.call.can_retry && (
                    <button className="btn sm" onClick={() => void retryCall()} disabled={busy}>
                      <RotateCw size={13} /> Znovu
                    </button>
                  )}
                  {detailData?.call.can_cancel && (
                    <button
                      className="btn sm danger"
                      onClick={() => setConfirmCancel(true)}
                      disabled={busy}
                    >
                      <X size={13} /> Zrušit
                    </button>
                  )}
                  <button className="btn sm" onClick={() => setSelectedId(null)}>
                    Zavřít
                  </button>
                </div>
              </div>
            )
          }
        >
          {!detailData && (
            <>
              {detail.error ? (
                <ErrorState
                  title="Detail simulace"
                  message={detail.error}
                  onRetry={() => void detail.reload()}
                />
              ) : (
                <div className="skeleton" style={{ height: 220 }} />
              )}
            </>
          )}

          {detailData && (
            <div className="stack" style={{ gap: 16 }}>
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <OutboundStatusBadge status={detailData.call.status} />
                <SimulatedTag />
                <span className="cell-sub" style={{ margin: 0 }}>
                  {detailData.call.attempts > 0
                    ? `Pokusů: ${detailData.call.attempts + 1}`
                    : "První pokus"}
                </span>
              </div>

              <p className="oc-detail-purpose">{detailData.call.purpose}</p>

              {detailData.call.error_message && (
                <div className="alert danger" role="alert">
                  <AlertTriangle size={15} />
                  <div className="alert-body">{detailData.call.error_message}</div>
                </div>
              )}

              <dl className="dl">
                <dt>Klient</dt>
                <dd>{detailData.call.client_name ?? "—"}</dd>
                <dt>Příjemce</dt>
                <dd className="mono">{formatOutboundPhone(detailData.call.recipient_phone)}</dd>
                <dt>Kontakt</dt>
                <dd>{detailData.call.contact_name || "—"}</dd>
                <dt>Asistent</dt>
                <dd>{detailData.call.assistant_name || "Nepřiřazený"}</dd>
                <dt>Vytvořeno</dt>
                <dd>{dateTimeCz(detailData.call.created_at)}</dd>
                <dt>Naplánováno</dt>
                <dd>
                  {detailData.call.scheduled_for
                    ? dateTimeCz(detailData.call.scheduled_for)
                    : "—"}
                </dd>
                <dt>Délka</dt>
                <dd>
                  {detailData.call.duration_seconds
                    ? `${duration(detailData.call.duration_seconds)} min`
                    : "—"}
                </dd>
                <dt>Výsledek</dt>
                <dd>{detailData.call.result_note || "—"}</dd>
              </dl>

              <div>
                <h3 className="oc-section-title">Historie událostí</h3>
                <OutboundTimeline events={detailData.events} />
              </div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
