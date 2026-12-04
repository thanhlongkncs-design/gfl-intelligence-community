import { useCallback, useEffect, useRef, useState } from "react";
import { api, OperationError, OPERATIONS_CHANGED, setRecordVisibility } from "./api/operationsApi";
import { DEFAULT_PUSH_PREFERENCES, type PushPreferences } from '@shared/watchSettings';

let workerRegistration: Promise<ServiceWorkerRegistration> | undefined;
export function registerNotificationWorker() {
  if (!isSecureContext || !('serviceWorker' in navigator)) return Promise.reject(new Error('Unsupported'));
  return workerRegistration ??= navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(error => {
    workerRegistration = undefined;
    throw error;
  });
}
/** Shared-browser logout: revoke the owned device before dropping the session, then unsubscribe locally. */
export async function revokeLocalPush(authenticated = true) {
  if (!('serviceWorker' in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration('/');
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  try {
    if (authenticated) await api('operations/notifications/push/devices/revoke', 'POST', { endpoint: subscription.endpoint });
  } finally { await subscription.unsubscribe(); }
}

export interface PushDevice { id: string; label: string; created_at: string; updated_at: string }
interface PushStatus { configured: boolean; publicKey?: string; preferences: PushPreferences; devices: PushDevice[] }
export function usePushSettings() {
  const supported = isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(supported ? Notification.permission : 'unsupported');
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [label, setLabel] = useState('Trình duyệt của tôi');
  const reload = useCallback(async () => {
    setStatus(await api<PushStatus>('operations/notifications/push'));
    if (supported) setPermission(Notification.permission);
  }, [supported]);
  useEffect(() => {
    void reload().catch(() => setError('Chưa tải được cài đặt thông báo.')).finally(() => setLoading(false));
    const focus = () => { if (supported) setPermission(Notification.permission); };
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [reload, supported]);
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { await fn(); await reload(); }
    catch (e) { setError(e instanceof Error ? e.message : 'Chưa lưu được cài đặt.'); }
    finally { setBusy(false); }
  };
  const save = (preferences: PushPreferences) => run(async () => {
    const previous = status;
    setStatus(current => current ? { ...current, preferences } : current);
    try { await api('operations/notifications/push/preferences','PUT',preferences); }
    catch (error) { setStatus(previous); throw error; }
  });
  // Called only from the explicit enable button. Never prompt during render/load/install.
  const enable = () => run(async () => {
    if (!supported || !status?.configured || !status.publicKey) return;
    const result = await Notification.requestPermission();
    setPermission(result);
    if (result !== 'granted') return;
    await registerNotificationWorker();
    const registration = await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    const key = Uint8Array.from(atob(status.publicKey.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
    const previousKey = subscription?.options?.applicationServerKey;
    if (subscription && previousKey && new Uint8Array(previousKey).join() !== key.join()) {
      await api('operations/notifications/push/devices/revoke','POST',{ endpoint: subscription.endpoint });
      await subscription.unsubscribe(); subscription = null;
    }
    subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const register = async (device: PushSubscription) => {
      const json = device.toJSON();
      await api('operations/notifications/push/devices','POST',{ endpoint: json.endpoint, keys: json.keys, label: label.trim() || 'Trình duyệt của tôi' });
    };
    try { await register(subscription); }
    catch (error) {
      if (!(error instanceof OperationError) || error.status !== 409
        || (error.data as { code?: unknown } | null)?.code !== 'PUSH_ENDPOINT_OWNED') throw error;
      // Never transfer/revoke another account's server row. Retire the locally
      // controlled subscription, then register a different endpoint exactly once.
      const previousEndpoint = subscription.endpoint;
      if (!await subscription.unsubscribe().catch(() => false)) {
        throw new Error('Chưa hủy được đăng ký cũ. Vui lòng tải lại GFL rồi thử bật lại.');
      }
      try { subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }); }
      catch { throw new Error('Chưa tạo được đăng ký mới. Vui lòng tải lại GFL rồi thử bật lại.'); }
      if (subscription.endpoint === previousEndpoint) {
        await subscription.unsubscribe().catch(() => false);
        throw new Error('Trình duyệt chưa cấp đăng ký mới. Vui lòng tải lại GFL rồi thử bật lại.');
      }
      try { await register(subscription); } // One registration retry only.
      catch (retryError) {
        // This subscription was created solely for the failed retry. Retire only
        // that local object; server ownership is unconfirmed, so do not revoke a row.
        if (!await subscription.unsubscribe().catch(() => false)) {
          throw new Error('Chưa hủy được đăng ký mới. Vui lòng tắt quyền thông báo của GFL trong cài đặt trình duyệt rồi thử lại.');
        }
        throw retryError;
      }
    }
    await api('operations/notifications/push/preferences','PUT',{ ...status.preferences, enabled: true });
  });
  const revoke = (id: string) => run(async () => {
    await api(`operations/notifications/push/devices/${id}`,'DELETE');
  });
  return { status, permission, loading, busy, error, label, setLabel, enable, revoke, save,
    preferences: status?.preferences ?? DEFAULT_PUSH_PREFERENCES, retry: () => run(reload) };
}

export interface AppNotification {
  id: string;
  type: string;
  severity: "info" | "warning" | "critical";
  title: string;
  body: string;
  deep_link: string;
  monitor_id: string | null;
  created_at: string;
  read_at: string | null;
}

const PAGE = 30;

/**
 * The signed-in user's persisted notifications. The server creates them (also while no browser is
 * open); this hook only reads, marks read, and keeps the unread badge fresh.
 */
export function useNotifications(active: boolean) {
  const [hidden, setHidden] = useState(false), [visibilityError,setVisibilityError] = useState(''), [visibilityBusy,setVisibilityBusy] = useState(false);
  const [visibilityFeedback,setVisibilityFeedback] = useState('');
  const [items, setItems] = useState<AppNotification[]>([]);
  const [unread, setUnread] = useState(0);
  const [shown, setShown] = useState(PAGE);
  const [more, setMore] = useState(false);
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    const r = await api<{ items: AppNotification[]; unread: number }>(`operations/notifications?limit=${shown}&visibility=${hidden ? 'hidden' : 'visible'}`);
    if (mine !== seq.current) return; // an older answer never replaces a newer one
    setItems(r.items);
    setUnread(r.unread);
    setMore(r.items.length >= shown);
  }, [shown,hidden]);
  useEffect(() => {
    if (!active) return;
    void load().catch(() => {});
    let timer: ReturnType<typeof setTimeout>;
    const soon = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!document.hidden) void load().catch(() => {});
      }, 150);
    };
    const interval = setInterval(soon, 15000);
    window.addEventListener(OPERATIONS_CHANGED, soon);
    window.addEventListener("focus", soon);
    document.addEventListener("visibilitychange", soon);
    return () => {
      clearInterval(interval);
      clearTimeout(timer);
      window.removeEventListener(OPERATIONS_CHANGED, soon);
      window.removeEventListener("focus", soon);
      document.removeEventListener("visibilitychange", soon);
    };
  }, [active, load]);
  const markRead = async (id: string) => {
    setItems((rows) => rows.map((n) => (n.id === id && !n.read_at ? { ...n, read_at: new Date().toISOString() } : n)));
    if (!hidden) setUnread((n) => Math.max(0, n - (items.find((x) => x.id === id && !x.read_at) ? 1 : 0)));
    await api(`operations/notifications/${id}/read`, "POST", {}).catch(() => {});
    await load().catch(() => {});
  };
  const markAllRead = async () => {
    setItems((rows) => rows.map((n) => ({ ...n, read_at: n.read_at ?? new Date().toISOString() })));
    setUnread(0);
    await api("operations/notifications/read-all", "POST", {}).catch(() => {});
    await load().catch(() => {});
  };
  const changeVisibility = async (ids:string[]) => {
    if (!ids.length || visibilityBusy) return;
    setVisibilityBusy(true);setVisibilityError('');setVisibilityFeedback('');
    try { await setRecordVisibility('NOTIFICATION',ids.slice(0,100),!hidden);await load();setVisibilityFeedback(hidden ? 'Đã khôi phục thông báo.' : 'Đã xóa thông báo; bạn có thể khôi phục trong Đã xóa.'); }
    catch(e) { setVisibilityError(e instanceof Error ? e.message : 'Chưa đổi được hiển thị.'); }
    finally { setVisibilityBusy(false); }
  };
  return { items, unread, more, hidden, visibilityError, visibilityFeedback, visibilityBusy, changeVisibility,
    setHidden:(value:boolean)=>{++seq.current;setItems([]);setShown(PAGE);setVisibilityError('');setHidden(value);},
    loadMore: () => setShown((n) => n + PAGE), markRead, markAllRead, reload: load };
}
