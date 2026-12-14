import { useEffect, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { api, type Me } from "./api";
import { Shell } from "./components/ui";
import Login from "./pages/Login";
import {
  AdminAssistants,
  AdminAudit,
  AdminClientDetail,
  AdminClients,
  AdminInvoices,
  AdminNotifications,
  AdminOverview,
  AdminUsage,
} from "./pages/admin";
import { AdminPricing } from "./pages/pricing";
import { AdminPricingEngine } from "./pages/admin-pricing";
import { AdminSms } from "./pages/admin-sms";
import { AdminWhatsapp } from "./pages/admin-whatsapp";
import { AdminOutbound } from "./pages/admin-outbound";
import { AdminAutomations } from "./pages/admin-automations";
import { AdminAppointments } from "./pages/admin-appointments";
import { AdminCrm } from "./pages/admin-crm";
import { PortalAssistants } from "./pages/portal-assistants";
import { PortalBudget } from "./pages/portal-budget";
import { PortalNotifications } from "./pages/portal-notifications";
import { PortalActivity } from "./pages/portal-activity";
import { PortalActivityDetail } from "./pages/portal-activity-detail";
import { PortalSms } from "./pages/portal-sms";
import { PortalWhatsapp } from "./pages/portal-whatsapp";
import { PortalOutbound } from "./pages/portal-outbound";
import { PortalAppointments } from "./pages/portal-appointments";
import { PortalRequests } from "./pages/portal-requests";
import {
  PortalAssistant,
  PortalBilling,
  PortalCalls,
  PortalDashboard,
  PortalSettings,
  PortalUsage,
} from "./pages/portal";

function AppRoutes() {
  const [user, setUser] = useState<Me | null>(null);
  const [ready, setReady] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    api<{ user: Me }>("/auth/me")
      .then((data) => setUser(data.user))
      .catch(() => setUser(null))
      .finally(() => setReady(true));
  }, []);

  async function logout() {
    await api("/auth/logout", { method: "POST" }).catch(() => {});
    setUser(null);
    navigate("/", { replace: true });
  }

  if (!ready) {
    return (
      <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", color: "var(--muted)" }}>
        Načítám rBoard…
      </div>
    );
  }

  if (!user) {
    return <Login onLogin={(next) => { setUser(next); navigate(next.role === "admin" ? "/admin" : "/portal", { replace: true }); }} />;
  }

  const admin = user.role === "admin";
  const hasFeature = (user.features ?? []).includes("activity_center");
  const hasSms = (user.features ?? []).includes("sms");
  const hasWhatsapp = (user.features ?? []).includes("whatsapp");
  const hasOutbound = (user.features ?? []).includes("outbound_calls");
  const hasAppointments = (user.features ?? []).includes("appointment_booking");
  const hasCrm = (user.features ?? []).includes("crm_handoffs");

  return (
    <Shell user={user} onLogout={logout}>
      <Routes>
        <Route path="/" element={<Navigate to={admin ? "/admin" : "/portal"} replace />} />

        {admin ? (
          <>
            <Route path="/admin" element={<AdminOverview />} />
            <Route path="/admin/klienti" element={<AdminClients />} />
            <Route path="/admin/klienti/:id" element={<AdminClientDetail />} />
            <Route path="/admin/asistenti" element={<AdminAssistants />} />
            <Route path="/admin/sazebnik" element={<AdminPricing />} />
            <Route path="/admin/spotreba" element={<AdminUsage />} />
            <Route path="/admin/fakturace" element={<AdminInvoices />} />
            <Route path="/admin/upozorneni" element={<AdminNotifications />} />
            <Route path="/admin/audit" element={<AdminAudit />} />
            <Route path="/admin/sms" element={<AdminSms />} />
            <Route path="/admin/whatsapp" element={<AdminWhatsapp />} />
            <Route path="/admin/outbound" element={<AdminOutbound />} />
            <Route path="/admin/automatizace" element={<AdminAutomations />} />
            <Route path="/admin/rezervace" element={<AdminAppointments />} />
            <Route path="/admin/crm" element={<AdminCrm />} />
            <Route path="/admin/cenovy-engine" element={<AdminPricingEngine />} />
            <Route path="/portal/*" element={<Navigate to="/admin" replace />} />
          </>
        ) : (
          <>
            <Route path="/portal" element={<PortalDashboard />} />
            <Route path="/portal/asistenti" element={<PortalAssistants />} />
            <Route path="/portal/asistent/:id" element={<PortalAssistant />} />
            <Route path="/portal/hovory" element={<PortalCalls />} />
            <Route path="/portal/spotreba" element={<PortalUsage />} />
            <Route path="/portal/rozpocet" element={<PortalBudget />} />
            <Route path="/portal/notifikace" element={<PortalNotifications />} />
            <Route path="/portal/fakturace" element={<PortalBilling />} />
            <Route path="/portal/nastaveni" element={<PortalSettings />} />
            {/*
              Aktivita je prémiová: bez zapnuté funkce se sem nesmí dostat ani
              přímým odkazem. Backend by request odmítl tak jako tak, ale
              prázdná stránka s chybou 403 je horší zážitek než přesměrování.
            */}
            <Route
              path="/portal/aktivita"
              element={hasFeature ? <PortalActivity /> : <Navigate to="/portal" replace />}
            />
            <Route
              path="/portal/aktivita/:id"
              element={hasFeature ? <PortalActivityDetail /> : <Navigate to="/portal" replace />}
            />
            <Route
              path="/portal/rezervace"
              element={hasAppointments ? <PortalAppointments /> : <Navigate to="/portal" replace />}
            />
            <Route
              path="/portal/pozadavky"
              element={hasCrm ? <PortalRequests /> : <Navigate to="/portal" replace />}
            />
            <Route
              path="/portal/sms"
              element={hasSms ? <PortalSms /> : <Navigate to="/portal" replace />}
            />
            <Route
              path="/portal/whatsapp"
              element={hasWhatsapp ? <PortalWhatsapp /> : <Navigate to="/portal" replace />}
            />
            <Route
              path="/portal/outbound"
              element={hasOutbound ? <PortalOutbound /> : <Navigate to="/portal" replace />}
            />
            <Route path="/admin/*" element={<Navigate to="/portal" replace />} />
          </>
        )}

        <Route path="*" element={<Navigate to={admin ? "/admin" : "/portal"} replace />} />
      </Routes>
    </Shell>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}
