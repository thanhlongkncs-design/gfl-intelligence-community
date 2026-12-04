import {
  FileText,
  LayoutDashboard,
  Search,
  BookmarkCheck,
  Ship,
  Inbox,
  Settings,
} from "lucide-react";
import type { ModuleId } from "@shared/types";
/** One navigation definition for shell, mobile drawer and command search. */
export const navigation = [
  {
    id: "executive",
    label: "Tổng quan",
    icon: LayoutDashboard,
    keywords: "tong quan dashboard overview",
  },
  {
    id: "requests",
    label: "Yêu cầu khách hàng",
    icon: Inbox,
    keywords: "yeu cau email request rfq khach hang",
  },
  {
    id: "planner",
    label: "Tìm phương án",
    icon: Search,
    keywords: "tim phuong an planner lich tau gia schedule",
  },
  {
    id: "rates",
    label: "Báo giá khách hàng",
    icon: FileText,
    keywords: "bao gia quote quotation",
  },
  {
    id: "tracking",
    label: "Booking & lô hàng",
    icon: Ship,
    keywords: "booking shipment lo hang",
  },
  {
    id: "watchlist",
    label: "Theo dõi & Cảnh báo",
    icon: BookmarkCheck,
    keywords: "theo doi canh bao monitoring alert",
  },
  {
    id: "settings",
    label: "Cài đặt",
    icon: Settings,
    keywords: "cai dat settings carrier integrations hapag tich hop",
  },
] satisfies Array<{
  id: ModuleId;
  label: string;
  icon: typeof Search;
  keywords: string;
}>;

/** Local editors may cancel a screen/record change while retaining their draft. */
export const beforeNavigation = "gfl-before-navigate";
export const allowNavigation = () =>
  window.dispatchEvent(new Event(beforeNavigation, { cancelable: true }));
