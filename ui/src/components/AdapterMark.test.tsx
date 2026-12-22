import { existsSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AdapterMark } from "./AdapterMark";

describe("AdapterMark", () => {
  it("shows the official Antigravity icon for the local adapter only", () => {
    const src = "/brands/adapters/antigravity.svg";
    expect(renderToStaticMarkup(<AdapterMark type="antigravity_local" />)).toContain(`src="${src}"`);
    expect(renderToStaticMarkup(<AdapterMark type="antigravity_runtime" />)).not.toContain(src);
    expect(existsSync(path.resolve(import.meta.dirname, `../../public${src}`))).toBe(true);
  });
});
