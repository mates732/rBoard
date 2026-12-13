import { Link } from "react-router-dom";
import { MessageSquare, PhoneCall } from "lucide-react";
import { num, useApi } from "../api";
import { Card, Empty, ErrorState, PageHead, StatusBadge } from "../components/ui";

/** Asistent tak, jak ho vidí klient – bez technického ID a konfigurace. */
type PortalAssistantRow = {
  id: string;
  name: string;
  provider: string;
  phone_number: string;
  status: string;
  budget_paused: boolean;
  minutes: number;
  calls: number;
};

/**
 * Seznam asistentů.
 *
 * Jde o přehledovou stránku pro netechnického uživatele: co asistent umí
 * pozná z názvu a čísla, ne z konfigurace. Technické údaje (Vapi ID,
 * dashboard, config) se sem záměrně neposílají.
 */
export function PortalAssistants() {
  const { data, loading, error, reload } = useApi<{ assistants: PortalAssistantRow[] }>(
    "/portal/assistants",
  );

  if (loading) {
    return (
      <div className="stack">
        <div className="skeleton" style={{ height: 90 }} />
        <div className="skeleton" style={{ height: 180 }} />
      </div>
    );
  }
  if (error || !data) {
    return (
      <ErrorState
        title="Vaši asistenti"
        message={error ?? "Asistenty se nepodařilo načíst."}
        onRetry={reload}
      />
    );
  }

  const totalMinutes = data.assistants.reduce((sum, a) => sum + a.minutes, 0);
  const totalCalls = data.assistants.reduce((sum, a) => sum + a.calls, 0);

  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead
        title="Vaši asistenti"
        lead="Přehled virtuálních recepčních, které za vás přijímají hovory. Tento měsíc."
      />

      {data.assistants.length === 0 ? (
        <Card title="Zatím žádný asistent">
          <Empty>
            Nemáte nastaveného žádného asistenta. Ozvěte se nám a společně ho připravíme.
          </Empty>
        </Card>
      ) : (
        <>
          <div className="grid grid-3">
            <div className="card kpi">
              <div className="kpi-label">Asistenti</div>
              <div className="kpi-value">{data.assistants.length}</div>
              <div className="kpi-foot">celkem nastavených</div>
            </div>
            <div className="card kpi">
              <div className="kpi-label">Hovory tento měsíc</div>
              <div className="kpi-value">{num(totalCalls)}</div>
              <div className="kpi-foot">přijaté asistenty</div>
            </div>
            <div className="card kpi">
              <div className="kpi-label">Odbavené minuty</div>
              <div className="kpi-value">
                {num(totalMinutes, 0)}
                <small>min</small>
              </div>
              <div className="kpi-foot">délka hovorů za všechny asistenty</div>
            </div>
          </div>

          <div className="grid grid-2">
            {data.assistants.map((assistant) => (
              <Card key={assistant.id}>
                <div className="between" style={{ alignItems: "flex-start", gap: 12 }}>
                  <div>
                    <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>{assistant.name}</h3>
                    <div className="cell-sub mono" style={{ marginTop: 2 }}>
                      {assistant.phone_number}
                    </div>
                  </div>
                  <div className="stack" style={{ gap: 4, alignItems: "flex-end" }}>
                    <StatusBadge kind="assistant" value={assistant.status} />
                    {assistant.budget_paused && (
                      <span className="cell-sub" style={{ color: "var(--danger)" }}>
                        pozastaven rozpočtem
                      </span>
                    )}
                  </div>
                </div>

                <div className="budget-meters" style={{ gridTemplateColumns: "1fr 1fr 1fr", marginTop: 16 }}>
                  <div>
                    <div className="kpi-label">Hovory</div>
                    <div className="budget-figure sm">{num(assistant.calls)}</div>
                  </div>
                  <div>
                    <div className="kpi-label">Minuty hovorů</div>
                    <div className="budget-figure sm">{num(assistant.minutes, 0)}</div>
                  </div>
                  <div>
                    <div className="kpi-label">Poskytovatel</div>
                    <div className="budget-figure sm" style={{ fontSize: 13 }}>
                      {assistant.provider}
                    </div>
                  </div>
                </div>

                <div className="row" style={{ gap: 8, marginTop: 16 }}>
                  <Link className="btn sm" to={`/portal/asistent/${assistant.id}`}>
                    <MessageSquare size={14} /> Detail
                  </Link>
                  <Link className="btn sm" to={`/portal/hovory?asistent=${assistant.id}`}>
                    <PhoneCall size={14} /> Hovory
                  </Link>
                </div>
              </Card>
            ))}
          </div>
        </>
      )}

      <p className="notice" style={{ margin: 0 }}>
        Nového asistenta nebo změnu čísla zařídí váš správce rBoardu – stačí se ozvat.
      </p>
    </div>
  );
}
