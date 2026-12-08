import { describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import {
  getOrCreateCorpForgeReactRoot,
  type CorpForgeReactRootHost,
} from "./react-root";

describe("getOrCreateCorpForgeReactRoot", () => {
  it("reuses the existing root when the entry module runs again", () => {
    const host: CorpForgeReactRootHost = {};
    const container = {} as Parameters<typeof getOrCreateCorpForgeReactRoot>[1];
    const root = { render: vi.fn(), unmount: vi.fn() } as unknown as Root;
    const createRoot = vi.fn(() => root);

    expect(getOrCreateCorpForgeReactRoot(host, container, createRoot)).toBe(root);
    expect(getOrCreateCorpForgeReactRoot(host, container, createRoot)).toBe(root);
    expect(createRoot).toHaveBeenCalledTimes(1);
    expect(createRoot).toHaveBeenCalledWith(container);
  });
});
