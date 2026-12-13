import { useEffect, useState } from "react";
import { Check, Sparkles, X } from "lucide-react";
import { api, useApi } from "../api";
import { Card, Empty, Toast } from "./ui";
import { Switch } from "./budget";

/**
 * Jedna funkce tak, jak ji vrací admin API.
 *
 * `enabled`, `configured` a `operational` jsou tři různé věci a UI je musí
 * ukazovat odděleně – zapnutý přepínač bez konfigurace není funkční funkce.
 */
type FeatureRow = {
  key: string;
  name: string;
  description: string;
  category: "channels" | "premium" | "automation";
  implemented: boolean;
  integration: string | null;
  enabled: boolean;
  configured: boolean;
  operational: boolean;
  detail: string | null;
  updated_at: string | null;
  updated_by_name: string | null;
};

type Response = {
  features: FeatureRow[];
  categories: { key: FeatureRow["category"]; label: string }[];
};

const STATE_LABELS = {
  enabled: ["Zapnuto", "ok"],
  configured: ["Nakonfigurováno", "ok"],
  operational: ["V provozu", "ok"],
} as const;

/**
 * Malý štítek stavu.
 *
 * Nezapnutý stav je neutrální, ne červený – vypnutá funkce není chyba.
 * Ikona nese informaci i bez barvy (tisk, barvoslepost): jinak by štítek
 * „V provozu“ vypadal stejně, ať je stav pravdivý nebo ne.
 */
function StateChip({ on, label }: { on: boolean; label: string }) {
  return (
    <span
      className={`badge state-chip ${on ? "ok" : "neutral"}`}
      title={`${label}: ${on ? "ano" : "ne"}`}
      aria-label={`${label}: ${on ? "ano" : "ne"}`}
    >
      {on ? <Check size={11} aria-hidden /> : <X size={11} aria-hidden />}
      {label}
    </span>
  );
}

/**
 * Funkce a oprávnění klienta.
 *
 * Samostatná sekce detailu klienta. Stav se bere z databáze, takže přepínač
 * vždy odpovídá uložené hodnotě; po přepnutí se karta srovná s odpovědí API,
 * není potřeba obnovovat stránku.
 *
 * Vypnutí nikdy nemaže historii ani konfiguraci – jen zavře přístup.
 * Funkce, které v rBoardu zatím nemají kód, se zobrazují jako nedodělané a
 * nejdou uvést do provozu ani zapnutím.
 */
export function ClientFeatures({ clientId }: { clientId: string }) {
  const { data, loading, error, reload } = useApi<Response>(
    `/admin/clients/${clientId}/features`,
  );
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Lokální stav pro okamžitou odezvu; po odpovědi se srovná se serverem.
  const [local, setLocal] = useState<FeatureRow[]>([]);
  useEffect(() => {
    if (data) setLocal(data.features);
  }, [data]);

  async function toggle(feature: FeatureRow, next: boolean) {
    setBusy(feature.key);
    // Optimisticky jen `enabled`; `operational` dopočítá server, protože
    // závisí na konfiguraci, kterou UI nezná.
    setLocal((rows) =>
      rows.map((row) => (row.key === feature.key ? { ...row, enabled: next } : row)),
    );
    try {
      const result = await api<{ feature: FeatureRow; warning: string | null }>(
        `/admin/clients/${clientId}/features/${feature.key}`,
        { method: "PATCH", body: JSON.stringify({ enabled: next }) },
      );
      // Přesně to, co vrátil server – žádné domýšlení stavu v prohlížeči.
      setLocal((rows) => rows.map((row) => (row.key === feature.key ? result.feature : row)));
      setToast(
        result.warning ??
          (next
            ? `${feature.name} je zapnutá a v provozu – klient ji uvidí v portálu.`
            : `${feature.name} je vypnutá – klient k ní ztratí přístup. Historie zůstává.`),
      );
    } catch (err) {
      // Selhání vrátí přepínač do stavu ze serveru.
      setLocal((rows) =>
        rows.map((row) => (row.key === feature.key ? { ...row, enabled: feature.enabled } : row)),
      );
      setToast(err instanceof Error ? err.message : "Změnu se nepodařilo uložit.");
    } finally {
      setBusy(null);
    }
  }

  const groups = (data?.categories ?? []).map((category) => ({
    ...category,
    items: local.filter((feature) => feature.category === category.key),
  }));

  return (
    <Card
      title="Funkce a oprávnění"
      subtitle="Co má klient povolené, co je nakonfigurované a co je skutečně v provozu"
    >
      {toast && (
        <div style={{ marginBottom: 12 }}>
          <Toast message={toast} onDone={() => setToast(null)} />
        </div>
      )}

      {/* Legenda tří stavů – bez ní by nebylo jasné, proč zapnutá funkce nejede. */}
      <div className="feature-legend">
        <span>
          <StateChip on label="Zapnuto" /> administrátor povolil
        </span>
        <span>
          <StateChip on label="Nakonfigurováno" /> integrace je nastavená
        </span>
        <span>
          <StateChip on label="V provozu" /> klient to uvidí a smí použít
        </span>
      </div>

      {loading && <div className="skeleton" style={{ height: 160 }} />}

      {!loading && error && (
        <div className="stack" style={{ gap: 10, alignItems: "flex-start" }}>
          <Empty>{error}</Empty>
          <button className="btn sm" onClick={() => void reload()}>
            Zkusit znovu
          </button>
        </div>
      )}

      {!loading && !error && local.length === 0 && (
        <Empty>Žádné funkce nejsou k dispozici.</Empty>
      )}

      {!loading &&
        !error &&
        groups.map((group) =>
          group.items.length === 0 ? null : (
            <section key={group.key} className="feature-group">
              <h3 className="feature-group-title">{group.label}</h3>

              {group.items.map((feature) => (
                <div key={feature.key} className="feature-row feature-block">
                  <div className="feature-text">
                    <strong className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                      {feature.category === "premium" && (
                        <Sparkles size={14} style={{ color: "var(--accent-ink)" }} />
                      )}
                      {feature.name}
                      {!feature.implemented && (
                        <span className="badge warn" title="Funkce zatím nemá kód, nelze ji uvést do provozu">
                          <span className="badge-dot" />
                          Nedoděláno
                        </span>
                      )}
                    </strong>
                    <p>{feature.description}</p>

                    {/* Tři stavy vedle sebe, každý zvlášť. */}
                    <div className="feature-states">
                      <StateChip on={feature.enabled} label={STATE_LABELS.enabled[0]} />
                      <StateChip on={feature.configured} label={STATE_LABELS.configured[0]} />
                      <StateChip on={feature.operational} label={STATE_LABELS.operational[0]} />
                    </div>

                    {feature.detail && <p className="feature-detail">{feature.detail}</p>}

                    {feature.enabled && feature.updated_at && (
                      <p className="cell-sub" style={{ marginTop: 6 }}>
                        <Check size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                        Naposledy změněno {feature.updated_by_name ?? "administrátorem"}.
                      </p>
                    )}
                  </div>

                  <Switch
                    checked={feature.enabled}
                    onChange={(next) => void toggle(feature, next)}
                    label={
                      busy === feature.key
                        ? "Ukládám…"
                        : feature.enabled
                          ? "Zapnuto"
                          : "Vypnuto"
                    }
                    hint={feature.operational ? "Klient ji vidí" : "Klient ji neuvidí"}
                  />
                </div>
              ))}
            </section>
          ),
        )}
    </Card>
  );
}
