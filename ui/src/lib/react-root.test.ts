import { describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import {
  getOrCreateCrewforgeReactRoot,
  type CrewforgeReactRootHost,
} from "./react-root";

describe("getOrCreateCrewforgeReactRoot", () => {
  it("reuses the existing root when the entry module runs again", () => {
    const host: CrewforgeReactRootHost = {};
    const container = {} as Parameters<typeof getOrCreateCrewforgeReactRoot>[1];
    const root = { render: vi.fn(), unmount: vi.fn() } as unknown as Root;
    const createRoot = vi.fn(() => root);

    expect(getOrCreateCrewforgeReactRoot(host, container, createRoot)).toBe(root);
    expect(getOrCreateCrewforgeReactRoot(host, container, createRoot)).toBe(root);
    expect(createRoot).toHaveBeenCalledTimes(1);
    expect(createRoot).toHaveBeenCalledWith(container);
  });
});
