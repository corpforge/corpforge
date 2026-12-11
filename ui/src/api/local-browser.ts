import type { LocalBrowserWindowState } from "@corpforge/shared";
import { api } from "./client";

const windowPath = (companyId: string, connectionId: string) =>
  `/companies/${encodeURIComponent(companyId)}/tools/apps/${encodeURIComponent(connectionId)}/local-browser-window`;

/** Sign-in window on a Local Browser connection's saved Chrome profile. */
export const localBrowserApi = {
  window: (companyId: string, connectionId: string) =>
    api.get<LocalBrowserWindowState>(windowPath(companyId, connectionId), { cache: "no-store" }),
  open: (companyId: string, connectionId: string) =>
    api.post<LocalBrowserWindowState>(windowPath(companyId, connectionId), {}),
  close: (companyId: string, connectionId: string) =>
    api.delete<LocalBrowserWindowState & { closed: boolean }>(windowPath(companyId, connectionId)),
};
