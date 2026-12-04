import { useEffect, useRef, useState } from "react";
import { LogOut, UserRound } from "lucide-react";
import { Button } from "./ui";

type AccountProfileProps = {
  email: string;
  dataKind: string;
  dataMode: { schedules: string; prices: string };
  onLogout: () => void;
};

/** Native disclosure tab order, outside dismissal and Escape focus restoration. */
export function AccountProfile({ email, dataKind, dataMode, onLogout }: AccountProfileProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  return (
    <div className="relative" ref={root}>
      <Button
        ref={trigger}
        aria-label={`Tài khoản: ${email}`}
        aria-expanded={open}
        aria-controls={open ? "account-profile" : undefined}
        onClick={() => setOpen(!open)}
        className="flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
      >
        <UserRound className="h-5 w-5" aria-hidden="true" />
      </Button>
      {open && (
        <div
          id="account-profile"
          role="region"
          aria-label="Tài khoản nhân viên"
          className="absolute right-0 top-full mt-2 w-72 max-w-[calc(100vw-1.5rem)] rounded-xl border border-slate-200 bg-white p-3 shadow-lg"
        >
          <p className="text-xs text-slate-500">Nhân viên đã đăng nhập</p>
          <p className="mt-1 break-all text-sm font-semibold text-slate-900">{email}</p>
          <p className="mt-2 text-xs text-slate-600">Môi trường: {dataKind}</p>
          <p className="mt-1 text-xs text-slate-600">
            Nguồn hãng tàu · Lịch: {dataMode.schedules} · Giá: {dataMode.prices}
          </p>
          <Button
            className="mt-3 flex w-full items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm hover:bg-slate-50"
            onClick={onLogout}
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            Đăng xuất
          </Button>
        </div>
      )}
    </div>
  );
}
