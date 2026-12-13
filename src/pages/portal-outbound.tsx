import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  Clock3,
  PhoneOutgoing,
  Plus,
  RotateCw,
  Search,
  X,
} from "lucide-react";
import { api, dateTimeCz, duration, idempotencyKey, useApi } from "../api";
import { Card, Empty, ErrorState, Modal, PageHead, Toast } from "../components/ui";
import { OutboundStatusBadge, OutboundTimeline, SimulatedTag } from "../components/outbound";
import {
  OUTBOUND_STATUS_LABELS,
  formatOutboundPhone,
  isOutboundTerminal,
  localDateTimeValue,
  type OutboundCall,
  type OutboundEvent,
} from "../outbound";

/**
 * Odchozí hovory v klientském portálu.
 *
 * Klient zakládá požadavek, sleduje jeho stav, může ho zrušit nebo zkusit
 * znovu. Nikdy neposouvá simulaci – to je věc administrace. Díky tomu
 * nemůže z portálu „vyrobit“ dokončený hovor.
 *
 * Všechny hovory v ukázkovém prostředí jsou simulované. Nese to každý řádek
 * i detail a nad stránkou je stálé upozornění, že žádný telefonát neprobíhá.
 *
 * Portál nedostane scénář simulace, poskytovatele ani interní náklady;
 * backend je v odpovědi vůbec nemá.
 */

type OutboundList = {
  calls: OutboundCall[];
  total: number;
  page: number;
  limit: number;
  pageCount: number;
  mode: "live" | "simulation";
  filters: { status: string | null; q: string };
};

type OutboundDetail = {
  call: OutboundCall;
  events: OutboundEvent[];
  mode: "live" | "simulation";
};

type Assistant = {
  id: string;
  name: string;
  phone_number: string;
  status: string;
};

/** Popisek délky: nulová délka u požadavku není „0:00“, ale pomlčka. */
function durationLabel(call: OutboundCall): string {
  if (!call.duration_seconds) return "—";
  return duration(call.duration_seconds);
}

export function PortalOutbound() {
  const [status, setStatus] = useState("");
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [assistantId, setAssistantId] = useState("");
  const [phone, setPhone] = useState("");
  const [contactName, setContactName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [schedule, setSchedule] = useState(false);
  const [scheduledFor, setScheduledFor] = useState("");

  const listPath = useMemo(() => {
    const query = new URLSearchParams();
    if (status) query.set("status", status);
    if (appliedSearch) query.set("q", appliedSearch);
    query.set("page", String(page));
    return `/portal/outbound-calls?${query.toString()}`;
  }, [status, appliedSearch, page]);

  const list = useApi<OutboundList>(listPath);
  const assistants = useApi<{ assistants: Assistant[] }>("/portal/assistants");
  const detail = useApi<OutboundDetail>(
    selectedId ? `/portal/outbound-calls/${selectedId}` : null,
  );

  const mode = list.data?.mode;
  const simulated = mode === "simulation";
  const detailCall =
    detail.data && (!selectedId || detail.data.call.id === selectedId) ? detail.data : null;

  useEffect(() => {
    // Po prvním načtení předvybereme asistenta, aby formulář nebyl prázdný.
    if (!assistantId && assistants.data?.assistants.length) {
      setAssistantId(assistants.data.assistants[0].id);
    }
  }, [assistantId, assistants.data]);

  useEffect(() => {
    // Potvrzení zrušení nesmí zůstat otevřené u jiného hovoru.
    setConfirmCancel(false);
  }, [selectedId]);

  async function refreshAll() {
    await Promise.all([list.reload(), detail.reload()]);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setFormError(null);

    const cleaned = phone.replace(/[\s()/-]/g, "");
    if (!/^\+?\d{6,18}$/.test(cleaned)) {
      setFormError("Zadejte platné telefonní číslo – 6 až 18 číslic, případně s předvolbou +.");
      return;
    }
    if (purpose.trim().length < 3) {
      setFormError("Napište prosím, proč se má volat – alespoň 3 znaky.");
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
      if (Number.isNaN(when.getTime())) {
        setFormError("Datum naplánování není platné.");
        return;
      }
      if (when.getTime() <= Date.now()) {
        setFormError("Naplánování musí být v budoucnosti.");
        return;
      }
      scheduledIso = when.toISOString();
    }

    setBusy(true);
    try {
      const result = await api<{ call: OutboundCall; duplicate: boolean }>(
        "/portal/outbound-calls",
        {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey() },
          body: JSON.stringify({
            assistantId: assistantId || null,
            recipientPhone: phone,
            contactName: contactName.trim() || null,
            purpose: purpose.trim(),
            scheduledFor: scheduledIso,
          }),
        },
      );
      setToast(
        result.duplicate
          ? "Stejný požadavek už existuje – duplicita nevznikla."
          : result.call.status === "scheduled"
            ? "Požadavek naplánován. Hovor se v simulaci neuskuteční."
            : "Požadavek vytvořen. Hovor se v simulaci neuskuteční.",
      );
      setPhone("");
      setContactName("");
      setPurpose("");
      setSchedule(false);
      setScheduledFor("");
      await list.reload();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Požadavek se nepodařilo vytvořit.");
    } finally {
      setBusy(false);
    }
  }

  async function cancelCall() {
    if (!selectedId) return;
    setBusy(true);
    try {
      await api<{ call: OutboundCall }>(`/portal/outbound-calls/${selectedId}/cancel`, {
        method: "POST",
      });
      setToast("Hovor byl zrušen.");
      setConfirmCancel(false);
      await refreshAll();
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
      const result = await api<{ call: OutboundCall }>(
        `/portal/outbound-calls/${selectedId}/retry`,
        { method: "POST" },
      );
      setToast(
        result.call.status === "queued"
          ? "Hovor byl vrácen do fronty. V simulaci se dál neuskuteční."
          : "Hovor je znovu zařazen.",
      );
      await refreshAll();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Opakování se nepodařilo.");
    } finally {
      setBusy(false);
    }
  }

  const minSchedule = localDateTimeValue(new Date(Date.now() + 5 * 60 * 1000));
  const filtersActive = Boolean(status || appliedSearch);

  return (
    <div className="stack" style={{ gap: 18 }}>
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}

      <PageHead
        title="Odchozí hovory"
        lead="Požadavky na zavolání – komu, proč a kdy. Průběh hlídáte tady, historii najdete i v Aktivita."
        actions={
          filtersActive ? (
            <button
              className="btn sm"
              onClick={() => {
                setStatus("");
                setSearch("");
                setAppliedSearch("");
                setPage(1);
              }}
            >
              Zrušit filtry
            </button>
          ) : undefined
        }
      />

      {simulated && (
        <div className="alert warn" role="status">
          <AlertTriangle size={15} />
          <div className="alert-body">
            <strong>Simulační režim – žádný telefonát neprobíhá.</strong> Ukázková
            databáze nemá zapojenou produkční hlasovou bránu. Hovory se jen
            posouvají v simulaci, nikam se nevolá a nic se neúčtuje. Každý záznam
            je označený jako <SimulatedTag />.
          </div>
        </div>
      )}

      {/* Formulář a seznam vedle sebe drží jen na širokém displeji. Do 1440 px
          jde formulář pod seznam: šest sloupců tabulky potřebuje víc místa,
          jinak se účel zkrátí na pár znaků. */}
      <div className="grid grid-main oc-form-layout">
        <div className="stack">
          <Card
            title="Požadavky a hovory"
            subtitle={
              list.data
                ? `${list.data.total} ${list.data.total === 1 ? "záznam" : list.data.total < 5 ? "záznamy" : "záznamů"}`
                : undefined
            }
            actions={
              <div className="row" style={{ gap: 8 }}>
                <select
                  className="select"
                  aria-label="Filtr stavu hovoru"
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
            }
            flush
          >
            <div className="wa-filters" style={{ gridTemplateColumns: "minmax(0, 1fr)" }}>
              <form
                className="search"
                onSubmit={(event) => {
                  event.preventDefault();
                  setAppliedSearch(search.trim());
                  setPage(1);
                }}
              >
                <Search />
                <input
                  className="input"
                  placeholder="Jméno nebo číslo příjemce"
                  aria-label="Hledat odchozí hovor"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </form>
            </div>

            {list.loading && !list.data && (
              <div className="skeleton" style={{ height: 220, margin: 18 }} />
            )}
            {!list.loading && list.error && (
              <div style={{ padding: 18 }}>
                <ErrorState
                  title="Odchozí hovory se nepodařilo načíst"
                  message={list.error}
                  onRetry={() => void list.reload()}
                />
              </div>
            )}
            {!list.loading && !list.error && list.data && list.data.calls.length === 0 && (
              <Empty>
                {filtersActive
                  ? "Pro zvolené filtry se nic nenašlo. Zkuste jiný stav nebo zrušte filtry."
                  : "Zatím žádné odchozí hovory. Vytvořte první požadavek vpravo – v simulaci se nikam nevolá."}
              </Empty>
            )}
            {!list.loading && !list.error && list.data && list.data.calls.length > 0 && (
              <div className="table-wrap">
                <table className="oc-table">
                  <thead>
                    <tr>
                      <th>Vytvořeno</th>
                      <th>Příjemce</th>
                      <th>Účel</th>
                      <th>Stav</th>
                      <th className="num">Délka</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {list.data.calls.map((call) => (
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
                          <div>{call.contact_name || "Bez jména"}</div>
                          <div className="cell-sub mono">{formatOutboundPhone(call.recipient_phone)}</div>
                        </td>
                        <td style={{ maxWidth: 260 }}>
                          <div className="oc-purpose">{call.purpose}</div>
                        </td>
                        <td>
                          <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                            <OutboundStatusBadge status={call.status} />
                            {call.simulated && <SimulatedTag />}
                          </div>
                          {call.error_message && (
                            <div className="cell-sub" style={{ maxWidth: 180 }}>
                              {call.error_message}
                            </div>
                          )}
                        </td>
                        <td className="num">{durationLabel(call)}</td>
                        <td className="num">
                          <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
                            {call.can_retry && (
                              <button
                                className="btn sm"
                                disabled={busy}
                                onClick={async () => {
                                  setSelectedId(call.id);
                                  setBusy(true);
                                  try {
                                    await api(`/portal/outbound-calls/${call.id}/retry`, {
                                      method: "POST",
                                    });
                                    setToast("Hovor byl vrácen do fronty.");
                                    await list.reload();
                                  } catch (error) {
                                    setToast(
                                      error instanceof Error
                                        ? error.message
                                        : "Opakování se nepodařilo.",
                                    );
                                  } finally {
                                    setBusy(false);
                                  }
                                }}
                                title="Zkusit hovor znovu"
                              >
                                <RotateCw size={13} /> Znovu
                              </button>
                            )}
                            <button className="btn sm" onClick={() => setSelectedId(call.id)}>
                              Detail
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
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
          <Card
            title="Nový požadavek"
            subtitle={simulated ? "Simulace – hovor se neuskuteční" : undefined}
          >
            <form className="stack" style={{ gap: 12 }} onSubmit={submit}>
              <div className="field">
                <label htmlFor="oc-assistant">Asistent</label>
                <select
                  id="oc-assistant"
                  className="select"
                  value={assistantId}
                  onChange={(event) => setAssistantId(event.target.value)}
                  disabled={assistants.loading || !assistants.data?.assistants.length}
                >
                  {!assistants.data?.assistants.length && <option value="">Bez asistenta</option>}
                  {(assistants.data?.assistants ?? []).map((assistant) => (
                    <option key={assistant.id} value={assistant.id}>
                      {assistant.name}
                    </option>
                  ))}
                </select>
                <span className="hint">
                  {assistants.data?.assistants.length
                    ? "Kdo hovor povede. Volající číslo bereme z asistenta."
                    : "Asistent není potřeba – hovor půjde z firemního čísla."}
                </span>
              </div>

              <div className="field">
                <label htmlFor="oc-phone">Telefon příjemce</label>
                <input
                  id="oc-phone"
                  className="input"
                  inputMode="tel"
                  autoComplete="tel"
                  placeholder="+420 605 118 447"
                  value={phone}
                  onChange={(event) => setPhone(event.target.value)}
                  required
                />
                <span className="hint">Číslo se ukládá bez mezer; formátovat ho můžete s +.</span>
              </div>

              <div className="field">
                <label htmlFor="oc-contact">Jméno kontaktu (nepovinné)</label>
                <input
                  id="oc-contact"
                  className="input"
                  maxLength={120}
                  placeholder="Petra Svobodová"
                  value={contactName}
                  onChange={(event) => setContactName(event.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="oc-purpose">Účel hovoru</label>
                <textarea
                  id="oc-purpose"
                  className="textarea"
                  rows={3}
                  maxLength={500}
                  placeholder="Potvrzení rezervace na čtvrtek 9:00."
                  value={purpose}
                  onChange={(event) => setPurpose(event.target.value)}
                  required
                />
                <span className="hint">{purpose.length} / 500 znaků · co má asistent vyřídit</span>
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
                    required
                  />
                )}
                <span className="hint">
                  <CalendarClock size={11} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                  Bez naplánování se požadavek zařadí hned do fronty.
                </span>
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
                disabled={busy || mode === "live" || !list.data}
              >
                <Plus size={15} />{" "}
                {busy ? "Vytvářím…" : schedule ? "Naplánovat hovor" : "Vytvořit požadavek"}
              </button>
              {mode === "live" && (
                <div className="alert danger" role="alert">
                  <AlertTriangle size={15} />
                  <div className="alert-body">
                    Živý režim není v této fázi dostupný. Reálné hovory zatím
                    spustit nelze – proto je vytváření požadavků vypnuté.
                  </div>
                </div>
              )}
            </form>
          </Card>

          <Card title="Jak to funguje" flush>
            <div style={{ padding: "14px 18px", fontSize: 12.5, color: "var(--muted)", lineHeight: 1.65 }}>
              <p style={{ margin: 0 }}>
                <PhoneOutgoing size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                Požadavek se objeví v seznamu i v Activity Center. Hovor zrušíte,
                dokud nezačal nebo ne skončil; po nezvednutí nebo chybě ho můžete
                zkusit znovu, nejvýš třikrát.
              </p>
            </div>
          </Card>
        </div>
      </div>

      {selectedId && (
        <Modal
          title="Detail odchozího hovoru"
          onClose={() => setSelectedId(null)}
          footer={
            confirmCancel ? (
              <div className="between" style={{ width: "100%", gap: 12 }}>
                <span className="cell-sub" style={{ margin: 0 }}>
                  Opravdu hovor zrušit? Tuto akci nelze vzít zpět.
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
                  {detailCall?.call.simulated ? "Simulace – žádný telefonát neproběhl." : ""}
                </span>
                <div className="row" style={{ gap: 8 }}>
                  {detailCall?.call.can_retry && (
                    <button className="btn sm" onClick={() => void retryCall()} disabled={busy}>
                      <RotateCw size={13} /> Zkusit znovu
                    </button>
                  )}
                  {detailCall?.call.can_cancel && (
                    <button
                      className="btn sm danger"
                      onClick={() => setConfirmCancel(true)}
                      disabled={busy}
                    >
                      <X size={13} /> Zrušit hovor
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
          {!detailCall && (
            <>
              {detail.error ? (
                <ErrorState
                  title="Detail hovoru"
                  message={detail.error}
                  onRetry={() => void detail.reload()}
                />
              ) : (
                <div className="skeleton" style={{ height: 220 }} />
              )}
            </>
          )}

          {detailCall && (
            <div className="stack" style={{ gap: 16 }}>
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <OutboundStatusBadge status={detailCall.call.status} />
                {detailCall.call.simulated && <SimulatedTag />}
                <span className="cell-sub" style={{ margin: 0 }}>
                  {detailCall.call.attempts > 0
                    ? `Pokusů: ${detailCall.call.attempts + 1}`
                    : "První pokus"}
                </span>
              </div>

              <p className="oc-detail-purpose">{detailCall.call.purpose}</p>

              {detailCall.call.error_message && (
                <div className="alert danger" role="alert">
                  <AlertTriangle size={15} />
                  <div className="alert-body">{detailCall.call.error_message}</div>
                </div>
              )}

              <dl className="dl">
                <dt>Příjemce</dt>
                <dd className="mono">{formatOutboundPhone(detailCall.call.recipient_phone)}</dd>
                <dt>Kontakt</dt>
                <dd>{detailCall.call.contact_name || "—"}</dd>
                <dt>Asistent</dt>
                <dd>{detailCall.call.assistant_name || "Nepřiřazený"}</dd>
                <dt>Vytvořeno</dt>
                <dd>{dateTimeCz(detailCall.call.created_at)}</dd>
                <dt>Naplánováno</dt>
                <dd>{detailCall.call.scheduled_for ? dateTimeCz(detailCall.call.scheduled_for) : "—"}</dd>
                <dt>Délka</dt>
                <dd>
                  {detailCall.call.duration_seconds
                    ? `${duration(detailCall.call.duration_seconds)} min`
                    : "—"}
                </dd>
                <dt>Výsledek</dt>
                <dd>{detailCall.call.result_note || "—"}</dd>
              </dl>

              {isOutboundTerminal(detailCall.call.status) && detailCall.call.ended_at && (
                <div className="cell-sub">
                  <Clock3 size={11} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                  Ukončeno {dateTimeCz(detailCall.call.ended_at)}
                </div>
              )}

              <div>
                <h3 className="oc-section-title">Průběh hovoru</h3>
                <OutboundTimeline events={detailCall.events} />
              </div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
