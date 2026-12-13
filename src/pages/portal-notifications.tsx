import { useState } from "react";
import { AlertTriangle, CheckCheck, Info, RotateCw, Wallet } from "lucide-react";
import { api, relative, useApi, type Notification } from "../api";
import { Card, Empty, PageHead, Toast } from "../components/ui";

/**
 * České skloňování podle počtu: 1 věc, 2–4 věci, 5+ věcí.
 * Bez toho stránka napsala „Máte 1 nepřečtených upozornění.“
 */
function plural(count: number, one: string, few: string, many: string) {
  if (count === 1) return one;
  if (count >= 2 && count <= 4) return few;
  return many;
}

/**
 * Upozornění klienta.
 *
 * Vlastní stránka místo zvonku: upozornění mají delší text a klient se k nim
 * vrací. Filtr „jen nepřečtená“ je výchozí, aby stránka nezačínala historií.
 * Označení přečtení jde po jednom i hromadně; obojí je scoped na vlastní
 * účet na serveru (RLS), tady se nic nefiltruje „naoko“.
 */
export function PortalNotifications() {
  const [unreadOnly, setUnreadOnly] = useState(true);
  const { data, loading, error, reload } = useApi<{
    notifications: Notification[];
    total: number;
    unread: number;
  }>(`/portal/notifications${unreadOnly ? "?unread=1" : ""}`);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function markRead(id: string) {
    setBusy(true);
    try {
      await api(`/portal/notifications/${id}/read`, { method: "POST" });
      void reload();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Upozornění se nepodařilo označit.");
    } finally {
      setBusy(false);
    }
  }

  async function markAll() {
    setBusy(true);
    try {
      const result = await api<{ marked: number }>("/portal/notifications/read-all", { method: "POST" });
      setToast(
        result.marked > 0
          ? `Označeno jako přečtené: ${result.marked}.`
          : "Žádné nepřečtené upozornění.",
      );
      void reload();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Označení se nepodařilo.");
    } finally {
      setBusy(false);
    }
  }

  const unread = data?.unread ?? 0;

  return (
    <div className="stack" style={{ gap: 18 }}>
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}

      <PageHead
        title="Upozornění"
        lead={unread > 0 ? `Máte ${unread} ${plural(unread, "nepřečtené upozornění", "nepřečtená upozornění", "nepřečtených upozornění")}.` : "Vše máte přečtené."}
        actions={
          unread > 0 ? (
            <button className="btn" onClick={markAll} disabled={busy}>
              <CheckCheck size={15} /> Označit vše jako přečtené
            </button>
          ) : undefined
        }
      />

      <div className="row" style={{ gap: 8 }}>
        <button
          className={`btn sm ${unreadOnly ? "primary" : ""}`}
          onClick={() => setUnreadOnly(true)}
        >
          Nepřečtená{unread > 0 ? ` (${unread})` : ""}
        </button>
        <button
          className={`btn sm ${!unreadOnly ? "primary" : ""}`}
          onClick={() => setUnreadOnly(false)}
        >
          Vše
        </button>
      </div>

      {loading && <div className="skeleton" style={{ height: 180 }} />}
      {error && (
        <Card>
          <div className="stack" style={{ gap: 12, alignItems: "flex-start" }}>
            <Empty>{error}</Empty>
            <button className="btn" onClick={() => void reload()}>
              <RotateCw size={14} /> Zkusit znovu
            </button>
          </div>
        </Card>
      )}

      {!loading && !error && data && data.notifications.length === 0 && (
        <Card title="Upozornění">
          <Empty>
            {unreadOnly
              ? "Žádná nepřečtená upozornění. Přepněte na „Vše“ pro historii."
              : "Zatím žádná upozornění."}
          </Empty>
        </Card>
      )}

      {!loading && data && data.notifications.length > 0 && (
        <Card title="Přehled upozornění" flush>
          {data.notifications.map((notification) => {
            const unreadItem = !notification.read_at;
            return (
              <div
                key={notification.id}
                className="alert-item"
                style={unreadItem ? { background: "var(--surface-2, #faf9f6)" } : undefined}
              >
                <div
                  className={`alert-icon badge ${
                    notification.severity === "critical"
                      ? "danger"
                      : notification.severity === "warning"
                        ? "warn"
                        : "info"
                  }`}
                  style={{ border: 0 }}
                >
                  {notification.severity === "critical" ? (
                    <AlertTriangle />
                  ) : notification.severity === "warning" ? (
                    <Wallet />
                  ) : (
                    <Info />
                  )}
                </div>
                <div className="alert-body">
                  <strong>
                    {notification.title}
                    {unreadItem && (
                      <span className="cell-sub" style={{ marginLeft: 8, color: "var(--accent)" }}>
                        nové
                      </span>
                    )}
                  </strong>
                  <p>{notification.body}</p>
                </div>
                <div className="stack" style={{ gap: 4, alignItems: "flex-end" }}>
                  <span className="alert-time">{relative(notification.created_at)}</span>
                  {unreadItem && (
                    <button className="btn ghost sm" disabled={busy} onClick={() => markRead(notification.id)}>
                      Označit přečtené
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </Card>
      )}

      <p className="cell-sub" style={{ margin: 0 }}>
        Upozornění posíláme u důležitých událostí – vyčerpání kreditu, nové faktury
        nebo pozastavení služby.
      </p>
    </div>
  );
}
