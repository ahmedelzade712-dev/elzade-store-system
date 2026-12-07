"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import {
  MAYAR_SYNC_EVENT, MAYAR_SYNC_RESULT_KEY, readLastMayarSync,
  synchronizeMayarStatuses, UPDATE_INTERVAL_MS,
} from "../../lib/mayarStatusSync";

export default function AutoMayarStatusUpdater() {
  const pathname = usePathname();
  const isLegalPage = pathname === "/privacy" || pathname === "/data-deletion";

  useEffect(() => {
    if (isLegalPage) return;
    const updateMayarStatuses = () => {
      void synchronizeMayarStatuses(true).catch(() => {});
    };
    const firstRunTimer = window.setTimeout(() => {
      updateMayarStatuses();
    }, 1500);

    const interval = window.setInterval(() => {
      updateMayarStatuses();
    }, UPDATE_INTERVAL_MS);

    function handleVisibilityChange() {
      if (document.visibilityState === "visible") {
        updateMayarStatuses();
      }
    }

    function handleOnline() {
      updateMayarStatuses();
    }
    function handleStorage(event: StorageEvent) {
      if (event.key !== MAYAR_SYNC_RESULT_KEY) return;
      const detail = readLastMayarSync();
      if (detail) window.dispatchEvent(new CustomEvent(MAYAR_SYNC_EVENT, { detail }));
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("online", handleOnline);
    window.addEventListener("storage", handleStorage);

    return () => {
      window.clearTimeout(firstRunTimer);
      window.clearInterval(interval);
      document.removeEventListener(
        "visibilitychange",
        handleVisibilityChange
      );
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("storage", handleStorage);
    };
  }, [isLegalPage]);

  return null;
}
