export const UPDATE_INTERVAL_MS = 5 * 60 * 1000;
export const MAYAR_SYNC_EVENT = "mayar-statuses-updated";
export const MAYAR_SYNC_RESULT_KEY = "elzade_mayar_status_last_success";
const SHARED_LOCK_KEY = "elzade_mayar_status_last_update";
const MIN_SHARED_GAP_MS = 4 * 60 * 1000;
const endpoint = "/api/mayar/order-status";

export type MayarSyncDetail = { updatedAt: string; reportRevision: string };
type SyncResult = MayarSyncDetail & { shipments: any[] };
let inFlight: Promise<SyncResult | null> | null = null;

export function readLastMayarSync(): MayarSyncDetail | null {
  try {
    const data = JSON.parse(window.localStorage.getItem(MAYAR_SYNC_RESULT_KEY) || "null");
    return typeof data?.updatedAt === "string" && typeof data?.reportRevision === "string" ? data : null;
  } catch {
    return null;
  }
}

export async function readMayarReportRevision(): Promise<string | null> {
  const response = await fetch(endpoint + "?report-revision=1", { cache: "no-store" });
  if (!response.ok) return null;
  const result = await response.json();
  return typeof result.reportRevision === "string" ? result.reportRevision : null;
}

export function synchronizeMayarStatuses(automatic = false, reuseAcrossTabs = false): Promise<SyncResult | null> {
  if (inFlight) return automatic ? inFlight : inFlight.then(result => result ?? synchronizeMayarStatuses(false, reuseAcrossTabs));
  const before = reuseAcrossTabs ? readLastMayarSync()?.updatedAt : null;
  async function run() {
    const now = Date.now();
    if (automatic && (document.visibilityState !== "visible" || navigator.onLine === false)) return null;
    if (reuseAcrossTabs) {
      const completed = readLastMayarSync();
      if (completed && completed.updatedAt !== before) return { ...completed, shipments: [] };
    }
    try {
      const previous = Number(window.localStorage.getItem(SHARED_LOCK_KEY) || 0);
      if (automatic && now - previous < MIN_SHARED_GAP_MS) return null;
      window.localStorage.setItem(SHARED_LOCK_KEY, String(now));
    } catch { /* Storage may be unavailable in a private window. */ }

    try {
      const response = await fetch(endpoint, { cache: "no-store" });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) throw Error(result?.error || "تعذّرت مزامنة حالات المعيار");
      if (typeof result.reportRevision !== "string" || typeof result.updatedAt !== "string") {
        throw Error("لم يؤكّد الخادم اكتمال مزامنة المعيار");
      }
      const detail = { updatedAt: result.updatedAt, reportRevision: result.reportRevision };
      try { window.localStorage.setItem(MAYAR_SYNC_RESULT_KEY, JSON.stringify(detail)); } catch { /* Local only. */ }
      window.dispatchEvent(new CustomEvent(MAYAR_SYNC_EVENT, { detail }));
      return result as SyncResult;
    } catch (error) {
      try { window.localStorage.removeItem(SHARED_LOCK_KEY); } catch { /* Local only. */ }
      const message = error instanceof Error ? error.message : "تعذّرت مزامنة حالات المعيار";
      window.dispatchEvent(new CustomEvent(MAYAR_SYNC_EVENT, { detail: { error: message } }));
      throw error;
    }
  }
  // The module promise also joins manual refreshes to an automatic request in this tab.
  // Web Locks keep requests in separate tabs from overlapping when supported.
  async function request() {
    return navigator.locks ? await navigator.locks.request(SHARED_LOCK_KEY, run) : await run();
  }
  const flight = request().finally(() => { inFlight = null; });
  inFlight = flight;
  return flight;
}

export function createMayarReportRefresh({
  load, readRevision, sync,
}: {
  load: () => Promise<boolean>;
  readRevision: () => Promise<string | null>;
  sync: () => Promise<MayarSyncDetail | null>;
}) {
  let displayedRevision: string | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  let manual: Promise<MayarSyncDetail | null> | null = null;
  function enqueue<T>(work: () => Promise<T>) {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  }
  async function reload(revision: string | null) {
    if (await load()) displayedRevision = revision;
  }
  return {
    open: () => enqueue(async () => reload(await readRevision().catch(() => null))),
    observe(detail: MayarSyncDetail) {
      if (manual) return Promise.resolve();
      return enqueue(async () => {
        if (detail.reportRevision !== displayedRevision) await reload(detail.reportRevision);
      });
    },
    refresh() {
      if (manual) return manual;
      manual = sync().then(async result => {
        if (result) await enqueue(() => reload(result.reportRevision));
        return result;
      }).finally(() => { manual = null; });
      return manual;
    },
  };
}
