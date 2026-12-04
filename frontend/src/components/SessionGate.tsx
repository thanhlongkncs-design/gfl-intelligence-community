import { Button, Input } from "./ui";
import React, { useEffect, useState } from "react";
import App from "../App";
import { api } from "../api/operationsApi";
import { Notice } from "./ui";
import { revokeLocalPush } from '../useNotifications';

export function SessionGate() {
  const [runtime, setRuntime] = useState<{
    appMode: string;
    dataKind: string;
  } | null>(null);
  const [user, setUser] = useState<{ id: string; email: string } | null>(null);
  const [loaded, setLoaded] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    api<{ appMode: string; dataKind: string }>("runtime")
      .then(async (r) => {
        setRuntime(r);
        if (r.appMode === "operational")
          setUser((await api<{ user: typeof user }>("auth/session")).user);
        setLoaded(true);
      })
      .catch((e) =>
        setError(e instanceof Error ? e.message : "Không thể kết nối máy chủ."),
      );
    const expired = () => {
      void revokeLocalPush(false).catch(() => {});
      setUser(null);
      setError("Phiên đã hết hạn. Vui lòng đăng nhập lại.");
      void api("auth/session").catch(() => {});
    };
    window.addEventListener("gfl-session-expired", expired);
    return () => window.removeEventListener("gfl-session-expired", expired);
  }, []);
  if (!loaded)
    return (
      <div className="p-6" role="status">
        {error || "Đang kết nối…"}
      </div>
    );

  if (user)
    return (
      <>
        <LegacyExportNotice />
        <App
          operational={{
            email: user.email,
            dataKind: runtime!.dataKind,
            logout: async () => {
              await revokeLocalPush().catch(() => {});
              await api("auth/logout", "POST");
              setUser(null);
              await api("auth/session");
            },
          }}
        />
      </>
    );
  return (
    <div className="min-h-dvh grid place-items-center bg-canvas p-4">
      <form
        className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-6 space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          const form = new FormData(e.currentTarget);
          try {
            setUser(
              (
                await api<{ user: typeof user }>("auth/login", "POST", {
                  email: form.get("email"),
                  password: form.get("password"),
                })
              ).user,
            );
          } catch (err) {
            setError(
              err instanceof Error ? err.message : "Không thể đăng nhập.",
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        <p className="text-center text-xl font-semibold text-ink-900">GFL Intelligence Community Edition</p>
        <h1 className="font-display text-xl font-bold">GFL Intelligence</h1>
        <p className="text-sm text-slate-500">
          Đăng nhập nhân viên · {runtime?.dataKind}
        </p>
        <label className="block text-sm">
          Email
          <Input
            name="email"
            type="email"
            autoComplete="username"
            required
            className="mt-1 w-full rounded-lg border p-2"
          />
        </label>
        <label className="block text-sm">
          Mật khẩu
          <Input
            name="password"
            type="password"
            autoComplete="current-password"
            required
            className="mt-1 w-full rounded-lg border p-2"
          />
        </label>
        {error && (
          <div role="alert">
            <Notice tone="danger">{error}</Notice>
          </div>
        )}
        <Button variant="primary" disabled={busy}
          className="w-full disabled:opacity-50">
          {busy ? "Đang đăng nhập…" : "Đăng nhập"}
        </Button>
      </form>
    </div>
  );
}

// One-time local export only. These keys are never used as application state or uploaded automatically.
function LegacyExportNotice() {
  // Closing the notice is remembered in this browser (the old data itself is never touched or deleted).
  const FLAG = "gfl.legacyNoticeDismissed";
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(FLAG) === "1";
    } catch {
      return false;
    }
  });
  const keys = [
    "gfl_ocean_smart_requests_v2",
    "gfl_ocean_monitoring_records_v4",
    "gfl_ocean_operational_alerts_v4",
    "gfl.customerQuote.markupPerContainer",
  ];
  let present = false;
  try {
    present = keys.some((k) => localStorage.getItem(k) !== null);
  } catch {}
  if (dismissed || !present) return null;
  return (
    <div className="border-b bg-amber-50 p-3 text-sm" role="status">
      Có dữ liệu trình duyệt cũ. PostgreSQL là nguồn vận hành; dữ liệu cũ chưa
      được nhập.
      <Button
        className="ml-2 rounded border bg-white px-2 py-1"
        onClick={() => {
          const storage = Object.fromEntries(
            keys
              .map((k) => [k, localStorage.getItem(k)])
              .filter(([, v]) => v !== null),
          );
          const url = URL.createObjectURL(
            new Blob(
              [
                JSON.stringify(
                  { exportVersion: "gfl-browser-v1", storage },
                  null,
                  2,
                ),
              ],
              { type: "application/json" },
            ),
          );
          const a = document.createElement("a");
          a.href = url;
          a.download = "gfl-legacy-browser-export.json";
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }}
      >
        Xuất dữ liệu cũ để đối soát
      </Button>
      <Button
        className="ml-2 underline"
        onClick={() => {
          try {
            localStorage.setItem(FLAG, "1");
          } catch {
            /* remembered for this page view only */
          }
          setDismissed(true);
        }}
      >
        Đóng thông báo
      </Button>
    </div>
  );
}
