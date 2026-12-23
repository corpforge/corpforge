import { describe, expect, it } from "vitest";
import {
  sanitizePostgresText,
  sanitizePostgresValue,
} from "./run-output-sanitization.js";

describe("sanitizePostgresText", () => {
  it("strips NUL characters and UTF-16 interleaved NUL bytes", () => {
    expect(sanitizePostgresText("\u0000N\u0000A\u0000M\u0000E\u0000")).toBe("NAME");
    expect(sanitizePostgresText("\u0000\u0000")).toBe("");
  });

  it("strips lone high and lone low surrogates while preserving valid surrogate pairs", () => {
    const loneHigh = "🚀".slice(0, 1);
    const loneLow = "🚀".slice(1);
    expect(sanitizePostgresText(`start${loneHigh}mid${loneLow}end`)).toBe("startmidend");
    expect(sanitizePostgresText(`${loneHigh}🚀`)).toBe("🚀");
    expect(sanitizePostgresText(`🚀${loneLow}`)).toBe("🚀");
    expect(sanitizePostgresText(`${loneHigh}\u0000${loneLow}`)).toBe("");
  });

  it("leaves normal text, accents, emojis, whitespace, and literal escape sequences untouched", () => {
    const normal =
      "Accents: áéíóúñüÁÉÍÓÚÑÜ\nCRLF:\r\nTab:\tEmojis: 🚀🧪👋👨‍👩‍👧‍👦🇪🇸 CJK: 再開 virtual:\\u0000file.js";
    expect(sanitizePostgresText(normal)).toBe(normal);
    expect(sanitizePostgresText("")).toBe("");
  });
});

describe("sanitizePostgresValue", () => {
  it("sanitizes nested strings, arrays, and object keys while preserving non-plain objects and clean references", () => {
    const loneHigh = "🧪".slice(0, 1);
    const createdAt = new Date("2026-12-23T12:00:00.000Z");
    const bytes = new Uint8Array([0, 1, 2]);
    const clean = { nested: ["ok", 42, true, null, createdAt, bytes] };
    expect(sanitizePostgresValue(clean)).toBe(clean);

    const dirty = {
      [`\u0000key${loneHigh}`]: {
        items: ["a\u0000b", { [`inner${loneHigh}`]: `val\u0000${loneHigh}` }],
        createdAt,
      },
      ok: "🚀",
    };
    const sanitized = sanitizePostgresValue(dirty);
    expect(sanitized).toEqual({
      key: {
        items: ["ab", { inner: "val" }],
        createdAt,
      },
      ok: "🚀",
    });
    expect((sanitized as unknown as { key: { createdAt: Date } }).key.createdAt).toBe(createdAt);
  });

  it("handles circular references and __proto__ keys safely", () => {
    const cyclic: Record<string, unknown> = { text: "hi\u0000there" };
    cyclic.self = cyclic;
    const sanitizedCyclic = sanitizePostgresValue(cyclic);
    expect(sanitizedCyclic.text).toBe("hithere");
    expect(sanitizedCyclic.self).toBe(sanitizedCyclic);

    const protoObj = JSON.parse('{"\\u0000__proto__":{"polluted":"x\\u0000y"}}') as Record<
      string,
      unknown
    >;
    const sanitizedProto = sanitizePostgresValue(protoObj);
    expect(Object.prototype.hasOwnProperty.call(sanitizedProto, "__proto__")).toBe(true);
    expect(
      (Object.getOwnPropertyDescriptor(sanitizedProto, "__proto__")?.value as Record<string, unknown>)
        .polluted,
    ).toBe("xy");
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it("keeps every value when cleaned keys collide, whatever order the keys arrive in", () => {
    expect(sanitizePostgresValue({ name: "first", "\u0000name": "second" })).toEqual({
      name: "first",
      duplicate_2_name: "second",
    });
    expect(sanitizePostgresValue({ "\u0000name": "second", name: "first" })).toEqual({
      name: "first",
      duplicate_2_name: "second",
    });
    expect(
      sanitizePostgresValue({
        "\u0000id": "b",
        "i\u0000d": "c",
        "\u0000duplicate_2_id": "e",
        duplicate_2_id: "d",
      }),
    ).toEqual({ id: "b", duplicate_2_id: "d", duplicate_3_id: "c", duplicate_2_duplicate_2_id: "e" });
  });
});
