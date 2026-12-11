// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { LocalBrowserWindowState, ToolConnection } from "@corpforge/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalBrowserProfilePanel } from "./LocalBrowserProfilePanel";

const api = vi.hoisted(() => ({
  window: vi.fn<(companyId: string, connectionId: string) => Promise<LocalBrowserWindowState>>(),
  open: vi.fn<(companyId: string, connectionId: string) => Promise<LocalBrowserWindowState>>(),
  close: vi.fn<(companyId: string, connectionId: string) => Promise<LocalBrowserWindowState & { closed: boolean }>>(),
}));
vi.mock("@/api/local-browser", () => ({ localBrowserApi: api }));

let root: Root | undefined;
let container: HTMLDivElement;
afterEach(async () => { if (root) await act(async () => root?.unmount()); container?.remove(); vi.clearAllMocks(); });

const connection = { id: "connection-1", companyId: "company-1", config: { sourceTemplateKey: "local-browser" } } as unknown as ToolConnection;

async function render(state: LocalBrowserWindowState, canConfigure = true) {
  api.window.mockResolvedValue(state);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => root!.render(
    <QueryClientProvider client={client}><LocalBrowserProfilePanel connection={connection} canConfigure={canConfigure} /></QueryClientProvider>,
  ));
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).toMatch(/fresh profile|saved profile|sign-in window/i);
  });
}
const button = (label: string) => Array.from(container.querySelectorAll("button")).find(b => b.textContent === label);

describe("Local Browser profile panel", () => {
  it("explains fresh profiles and offers no window", async () => {
    await render({ profile: "fresh", window: { state: "closed" } });
    expect(container.textContent).toContain("fresh profile");
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });

  it("opens the sign-in window and then offers to close it", async () => {
    await render({ profile: "saved", sharing: "parallel", exclusiveSites: { listed: [], detected: [] }, window: { state: "closed" } });
    expect(container.textContent).toContain("agents that run on this computer can read the profile folder");
    expect(container.textContent).toContain("Removing the connection deletes the profile.");
    api.open.mockResolvedValue({ profile: "saved", sharing: "parallel", exclusiveSites: { listed: [], detected: [] }, window: { state: "person", closesAt: "2026-12-10T10:30:00.000Z" } });
    await act(async () => button("Open sign-in window")!.click());
    expect(api.open).toHaveBeenCalledWith("company-1", "connection-1");
    await vi.waitFor(() => expect(container.textContent).toContain("closes by itself"));

    api.close.mockResolvedValue({ closed: true, profile: "saved", sharing: "parallel", exclusiveSites: { listed: [], detected: [] }, window: { state: "closed" } });
    await act(async () => button("Close sign-in window")!.click());
    expect(api.close).toHaveBeenCalledWith("company-1", "connection-1");
    await vi.waitFor(() => expect(container.textContent).toContain("The sign-in window is closed."));
  });

  it("disables opening while an agent run holds the profile", async () => {
    await render({ profile: "saved", sharing: "one", exclusiveSites: { listed: [], detected: [] }, window: { state: "run" } });
    expect(button("Open sign-in window")!.disabled).toBe(true);
    expect(container.textContent).toContain("An agent run is using the saved profile");
  });

  it("says how runs share the profile and lists the sites one browser uses at a time", async () => {
    await render({ profile: "saved", sharing: "parallel", exclusiveSites: { listed: ["bank.test"], detected: ["mail.test"] }, window: { state: "closed" } });
    expect(container.textContent).toContain("Runs use the saved sign-ins at the same time");
    expect(Array.from(container.querySelectorAll("li")).map(item => item.textContent))
      .toEqual(["bank.test", "mail.test (changes its sign-in on each use)"]);
  });

  it("shows the server's reason when the window cannot open", async () => {
    await render({ profile: "saved", sharing: "parallel", exclusiveSites: { listed: [], detected: [] }, window: { state: "closed" } });
    api.open.mockRejectedValue(new Error("Google Chrome is not installed on the computer that runs CorpForge. Install Chrome and try again."));
    await act(async () => button("Open sign-in window")!.click());
    await vi.waitFor(() => expect(container.querySelector("[role=alert]")?.textContent).toContain("Google Chrome is not installed"));
  });

  it("keeps the window controls for connection managers", async () => {
    await render({ profile: "saved", sharing: "parallel", exclusiveSites: { listed: [], detected: [] }, window: { state: "closed" } }, false);
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.textContent).toContain("A connection manager can open the sign-in window.");
  });
});
