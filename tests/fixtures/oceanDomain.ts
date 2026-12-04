/** Frozen test inputs. Application modules must never import this file. */
import fs from 'node:fs';
import type {
  ScheduleOption,
  SmartEmailRequest,
  MonitoringRecord,
  OperationalAlertItem,
  WatchlistEntry,
  DemoFreightRateOffer,
} from '../../shared/types.ts';
import { runDemoSnapshotComparison as compare } from '../../shared/oceanDomain.ts';
export * from '../../shared/oceanDomain.ts';
export const manifest = JSON.parse(
  fs.readFileSync(
    new URL('../../seed-data/gfl-demo-v1.json', import.meta.url),
    'utf8',
  ),
);
export const DEMO_SCHEDULE_SNAPSHOTS: ScheduleOption[] =
  manifest.scheduleSets.original;
export const DEMO_SNAPSHOT_PREVIOUS: ScheduleOption[] =
  manifest.scheduleSets.previous;
export const DEMO_SNAPSHOT_UPDATED: ScheduleOption[] =
  manifest.scheduleSets.updated;
export const DEMO_FREIGHT_RATE_OFFERS: DemoFreightRateOffer[] = manifest.offers;
export const INITIAL_SMART_EMAIL_REQUESTS: SmartEmailRequest[] = manifest.rfqs;
export const INITIAL_MONITORING_RECORDS: MonitoringRecord[] = manifest.monitors;
export const INITIAL_OPERATIONAL_ALERTS: OperationalAlertItem[] =
  manifest.alerts;
export const SEEDED_HISTORICAL_ALERTS: OperationalAlertItem[] =
  manifest.historicalAlerts;
export const INITIAL_SEEDED_WATCHLIST: WatchlistEntry[] =
  INITIAL_MONITORING_RECORDS.filter(
    (r) => r.schedule && r.activeStatus === 'ACTIVE',
  ).map((r) => ({
    schedule: r.schedule!,
    savedAt: r.createdAt,
    linkedCustomer: r.customerName,
  }));
export function runDemoSnapshotComparison(
  records: MonitoringRecord[],
  alerts: OperationalAlertItem[],
  a = DEMO_SNAPSHOT_PREVIOUS,
  b = DEMO_SNAPSHOT_UPDATED,
  stamp = '18/10/2026 · 08:15',
) {
  return compare(
    records,
    [
      ...SEEDED_HISTORICAL_ALERTS,
      ...alerts.filter(
        (a) => !SEEDED_HISTORICAL_ALERTS.some((h) => h.id === a.id),
      ),
    ],
    a,
    b,
    stamp,
  );
}
