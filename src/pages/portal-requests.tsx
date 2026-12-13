import { RefreshCw } from "lucide-react";
import { dateTimePrague, useApi } from "../api";
import { Card, Empty, ErrorState, Kpi, PageHead } from "../components/ui";

/**
 * Klientský portál – stav požadavků (Fáze 2D, workflow D).
 *
 * Zobrazení je záměrně úzké: souhrn a stav. Klient nikdy nevidí interní
 * přiřazení, historii změn ani poznámky zaměstnanců. Server navíc posílá jen
 * tyto sloupce, takže se nic interního nedostane ani do sítě.
 */

type Handoff = {
  id: string;
  summary: string;
  status: string;
  priority: string;
  createdAt: string;
  updatedAt: string;
};

/**
 * Stavy z pohledu klienta. `assigned` je interní informace, proto se zobrazuje
 * stejně jako „přijato“ – klient má vědět, že se na požadavku pracuje, ne komu
 * byl přidělen.
 */
const STATUS: Record<string, { label: string; tone: string }> = {
  new: { label: "Přijato", tone: "info" },
  assigned: { label: "Přijato", tone: "info" },
  in_progress: { label: "V řešení", tone: "warn" },
  closed: { label: "Uzavřeno", tone: "ok" },
};

export function PortalRequests() {
  const { data, error, loading, reload } = useApi<{ handoffs: Handoff[] }>("/portal/handoffs");
  const rows = data?.handoffs ?? [];
  const open = rows.filter((row) => row.status !== "closed");
  const inProgress = rows.filter((row) => row.status === "in_progress");
  const closed = rows.filter((row) => row.status === "closed");

  return (
    <div className="stack">
      <PageHead
        title="Požadavky"
        lead="Přehled toho, co jste nám předali. Vidíte jen souhrn a stav; interní poznámky a přiřazení zůstávají u nás."
        actions={
          <button className="btn" onClick={() => void reload()}>
            <RefreshCw /> Obnovit
          </button>
        }
      />

      {loading && <div className="skeleton" style={{ height: 160 }} />}
      {error && <ErrorState title="Požadavky se nepodařilo načíst" message={error} onRetry={reload} />}

      {data && (
        <>
          <div className="grid grid-3">
            <Kpi label="Otevřené" value={open.length} foot={<span>čekají na vyřízení</span>} />
            <Kpi label="V řešení" value={inProgress.length} foot={<span>pracujeme na nich</span>} />
            <Kpi label="Uzavřené" value={closed.length} foot={<span>vyřízené</span>} />
          </div>

          <Card title="Moje požadavky" subtitle="Od nejnovějšího. Uzavřené zůstávají v přehledu." flush>
            {rows.length === 0 ? (
              <div style={{ padding: 20 }}>
                <Empty>
                  Zatím žádné požadavky. Vzniknou, když nám zavoláte nebo si domluvíte termín.
                </Empty>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Požadavek</th>
                      <th>Stav</th>
                      <th>Vytvořeno</th>
                      <th>Aktualizováno</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => {
                      const status = STATUS[row.status] ?? { label: row.status, tone: "neutral" };
                      return (
                        <tr key={row.id}>
                          <td style={{ maxWidth: 520 }}>
                            <div className="handoff-summary">{row.summary}</div>
                          </td>
                          <td>
                            <span className={`badge ${status.tone}`}>{status.label}</span>
                          </td>
                          <td style={{ whiteSpace: "nowrap" }}>{dateTimePrague(row.createdAt)}</td>
                          <td style={{ whiteSpace: "nowrap" }}>{dateTimePrague(row.updatedAt)}</td>
                        </tr>
                      );
                    })}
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
