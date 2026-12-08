import { describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import {
  getOrCreateCorpforgeReactRoot,
  type CorpforgeReactRootHost,
} from "./react-root";

describe("getOrCreateCorpforgeReactRoot", () => {
  it("reuses the existing root when the entry module runs again", () => {
    const host: CorpforgeReactRootHost = {};
    const container = {} as Parameters<typeof getOrCreateCorpforgeReactRoot>[1];
    const root = { render: vi.fn(), unmount: vi.fn() } as unknown as Root;
    const createRoot = vi.fn(() => root);

    expect(getOrCreateCorpforgeReactRoot(host, container, createRoot)).toBe(root);
    expect(getOrCreateCorpforgeReactRoot(host, container, createRoot)).toBe(root);
    expect(createRoot).toHaveBeenCalledTimes(1);
    expect(createRoot).toHaveBeenCalledWith(container);
  });
});
