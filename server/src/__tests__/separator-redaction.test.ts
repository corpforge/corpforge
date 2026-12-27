import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redactEventPayload, redactSensitiveText } from "../redaction.js";
import { createAgentIdentityRedactor } from "../services/agent-identity-redaction.js";
import { canonicalNativeRunLogRedactionForms, redactCanonicalNativeRunLogChunk } from "../services/heartbeat/run-log.js";
import { sanitizePostgresText } from "../services/heartbeat/run-output-sanitization.js";
import { redactRegisteredSecretValues } from "../services/run-secret-redaction.js";

const HIDDEN = "***REDACTED***";
const token = ["gh", "p_"].join("") + "A1b2C3d4".repeat(4);
const jwt = [
  Buffer.from(JSON.stringify({ alg: "none", typ: "test" })).toString("base64url"),
  Buffer.from(JSON.stringify({ sub: "fixture-subject" })).toString("base64url"),
  "fixture_signature_part",
].join(".");
const separators = [["NUL", "\u0000"], ["lone high surrogate", "\ud800"], ["lone low surrogate", "\udc00"]] as const;
const split = (value: string, separator: string, at = Math.floor(value.length / 2)) =>
  value.slice(0, at) + separator + value.slice(at);
const cleaned = (value: unknown) => {
  const strings: string[] = [];
  const visit = (entry: unknown): void => {
    if (typeof entry === "string") strings.push(sanitizePostgresText(entry));
    else if (entry && typeof entry === "object") {
      for (const [key, child] of Object.entries(entry)) {
        strings.push(sanitizePostgresText(key));
        visit(child);
      }
    }
  };
  visit(value);
  return strings.join("\n");
};

describe.each(separators)("pattern redaction across a %s", (_name, separator) => {
  it("hides a split token and a split JWT and drops only that text's separators", () => {
    expect(redactEventPayload({ output: `use ${split(token, separator)} now`, note: `kept${separator}` }))
      .toEqual({ output: `use ${HIDDEN} now`, note: `kept${separator}` });
    expect(redactEventPayload({ output: split(jwt, separator), list: [split(jwt, separator)] }))
      .toEqual({ output: HIDDEN, list: [HIDDEN] });
    expect(redactSensitiveText(`use ${split(token, separator)} now`)).toBe(`use ${HIDDEN} now`);
  });

  it("detects a sensitive key by its clean form and stores the original name", () => {
    const key = split("apiKey", separator, 3);
    expect(redactEventPayload({ [key]: "opaque-value", nested: [{ [key]: { inner: "opaque-value" } }] }))
      .toEqual({ [key]: HIDDEN, nested: [{ [key]: HIDDEN }] });
  });

  it("hides the value after a split secret flag and in a split argv key", () => {
    const flag = split("--token", separator, 5);
    expect(redactEventPayload({ argv: [flag, "opaque-value", "--verbose"] }))
      .toEqual({ argv: [flag, HIDDEN, "--verbose"] });
    const argv = split("argv", separator);
    expect(redactEventPayload({ [argv]: ["--token", "opaque-value"] }))
      .toEqual({ [argv]: ["--token", HIDDEN] });
  });

  it("returns the exact text when hiding it with and without separators agrees", () => {
    const harmless = `plain${separator} text. ${separator}🚀 end${separator}`;
    expect(redactEventPayload({ output: harmless, command: harmless })).toEqual({ output: harmless, command: harmless });
    expect(redactEventPayload({ output: `a${separator}b ${token} c${separator}` }))
      .toEqual({ output: `a${separator}b ${HIDDEN} c${separator}` });
  });

  it("hides the whole text when the two readings disagree", () => {
    expect(redactEventPayload({ output: `${token}${separator}remainder` })).toEqual({ output: HIDDEN });
  });

  it("keeps visible-value exemptions bound to the exact name", () => {
    expect(redactEventPayload({ inputTokens: 5, [split("inputTokens", separator)]: 5 }))
      .toEqual({ inputTokens: 5, [split("inputTokens", separator)]: HIDDEN });
    expect(redactEventPayload({ authorizationReason: "allow_policy" })).toEqual({ authorizationReason: "allow_policy" });
  });

  it("gives the same result when it reads a stored payload again", () => {
    const stored = redactEventPayload({
      output: `a${separator}b ${token} c`, split: split(token, separator), both: `${token}${separator}rest`,
    });
    expect(redactEventPayload(stored)).toEqual(stored);
  });
});

describe.each(separators)("known value redaction across a %s", (_name, separator) => {
  const secret = "fixture-registered-value";

  it("replaces only the matching range and keeps everything else", () => {
    const text = `${separator}a🚀${separator}${[...secret].join(separator)}${separator}b${separator}${secret}`;
    expect(redactRegisteredSecretValues({ text }, [secret]))
      .toEqual({ text: `${separator}a🚀${separator}${HIDDEN}${separator}b${separator}${HIDDEN}` });
    expect(redactRegisteredSecretValues(`x${separator}y`, [secret])).toBe(`x${separator}y`);
  });

  it("matches clean-text redaction for overlapping values", () => {
    const values = [`${secret}-long`, secret];
    const text = `${split(`${secret}-long`, separator)} ${split(secret, separator)}${separator}`;
    expect(sanitizePostgresText(redactRegisteredSecretValues(text, values)))
      .toBe(redactRegisteredSecretValues(sanitizePostgresText(text), values));
  });

  it("recognizes the agent key in chunks and deltas at every cut", () => {
    const pem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const body = pem.split("\n")[1]!;
    const dirty = [...body].join(separator);
    for (let cut = 1; cut < dirty.length; cut += 1) {
      const redactor = createAgentIdentityRedactor(pem);
      const parts = [`x${separator}${dirty.slice(0, cut)}`, `${dirty.slice(cut)}${separator} y`];
      expect(parts.map((part) => redactor.chunk("stdout", part)).join("") + redactor.finish("stdout"))
        .toBe(`x${separator}${HIDDEN}${separator} y`);
      const deltas = parts.map((text) => redactor.delta("run:turn:item", { text }, "item").text);
      expect(deltas.join("")).toBe(`x${separator}${HIDDEN}${separator} y`);
    }
    expect(createAgentIdentityRedactor(pem).redact({ text: dirty })).toEqual({ text: HIDDEN });
  });

  it("counts a held tail without its separators", () => {
    const redactor = createAgentIdentityRedactor("0123456789abcdef");
    const short = [..."0123456"].join(separator);
    expect(redactor.chunk("stdout", short)).toBe("");
    expect(redactor.finish("stdout")).toBe(short);
    redactor.chunk("stdout", [..."01234567"].join(separator));
    expect(redactor.finish("stdout")).toBe(HIDDEN);
  });
});

describe("held separator limit", () => {
  const LIMIT = 1024;
  const pem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const body = pem.split("\n")[1]!;

  describe.each(separators)("with a %s", (_name, separator) => {
    it.each(["-", "M"])("holds a bounded tail after %s in chunks and deltas", (start) => {
      const redactor = createAgentIdentityRedactor(pem);
      expect(redactor.chunk("stdout", `hello ${start}`)).toBe("hello ");
      redactor.delta("run:turn:item", { text: `hello ${start}` }, "item");
      for (let count = 0; count < 4_000; count += 1) {
        expect(redactor.chunk("stdout", separator)).toBe("");
        expect(redactor.delta("run:turn:item", { text: separator }, "item").text).toBe("");
      }
      const held = start + separator.repeat(LIMIT);
      expect(redactor.finish("stdout")).toBe(held);
      expect(redactor.settleDeltas("run:turn:item", {}, false).outputTails)
        .toEqual([{ itemId: "item", payload: { text: held } }]);
    });

    it("keeps the exact text up to the limit and then loses only separators", () => {
      for (const [count, kept] of [[LIMIT, LIMIT], [LIMIT + 1, LIMIT]] as const) {
        const redactor = createAgentIdentityRedactor(pem);
        const output = redactor.chunk("stdout", `a${separator}-${separator.repeat(count)}`) + redactor.chunk("stdout", " b");
        expect(output + redactor.finish("stdout")).toBe(`a${separator}-${separator.repeat(kept)} b`);
      }
    });
  });

  it.each([
    ["NUL", ["\u0000"]],
    ["mixed separators", ["\ud800", "\u0000", "\udc00"]],
    ["mixed separators in one chunk", ["\ud800\u0000\udc00"]],
  ])("hides a key split by more separators than the limit: %s", (_name, chunks) => {
    for (const cut of [1, 7, body.length - 1]) {
      const redactor = createAgentIdentityRedactor(pem);
      let output = redactor.chunk("stdout", `x ${body.slice(0, cut)}`);
      for (let count = 0; count < 1_500; count += 1) {
        for (const chunk of chunks) output += redactor.chunk("stdout", chunk);
      }
      output += redactor.chunk("stdout", `${body.slice(cut)} y`) + redactor.finish("stdout");
      expect(output).toBe(`x ${HIDDEN} y`);
    }
  });

  it("keeps an emoji that is cut after the limit", () => {
    const [high, low] = ["🚀".slice(0, 1), "🚀".slice(1)];
    const ordinary = createAgentIdentityRedactor(pem);
    const output = ordinary.chunk("stdout", `-${"\u0000".repeat(LIMIT * 2)}${high}`) + ordinary.chunk("stdout", `${low} bye`);
    expect(sanitizePostgresText(output)).toBe("-🚀 bye");

    const secret = createAgentIdentityRedactor("fixture-🚀-value");
    expect(secret.chunk("stdout", `fixture-${"\u0000".repeat(LIMIT * 2)}${high}`)
      + secret.chunk("stdout", `${low}-value end`)).toBe(`${HIDDEN} end`);
  });

  it("returns every chunk unchanged when there is no value to find", () => {
    const redactor = createAgentIdentityRedactor();
    const chunk = `-${"\u0000".repeat(LIMIT * 2)}\ud83d`;
    expect(redactor.chunk("stdout", chunk)).toBe(chunk);
    expect(redactor.finish("stdout")).toBe("");
  });
});

describe("known values that contain a separator", () => {
  it.each(separators)("hides the same value in text with and without a %s", (_name, separator) => {
    const value = `fixture${separator}value`;
    expect(redactRegisteredSecretValues("a fixturevalue b", [value])).toBe(`a ${HIDDEN} b`);
    expect(redactRegisteredSecretValues(`a ${value} b`, [value])).toBe(`a ${HIDDEN} b`);
    expect(redactRegisteredSecretValues(`a${separator} fixturevalue b`, [value])).toBe(`a${separator} ${HIDDEN} b`);
    expect(redactRegisteredSecretValues("plain", [separator])).toBe("plain");
  });
});

describe("surrogate pairs cut between chunks", () => {
  const [high, low] = ["🚀".slice(0, 1), "🚀".slice(1)];

  it("keeps an ordinary emoji", () => {
    const redactor = createAgentIdentityRedactor("0123456789abcdef");
    const output = redactor.chunk("stdout", `hello 012${high}`) + redactor.chunk("stdout", `${low} bye`);
    expect(output + redactor.finish("stdout")).toBe("hello 012🚀 bye");
  });

  it.each(["🚀-fixture-value", "fixture-🚀-value", "fixture-value-🚀"])("hides the value %s", (secret) => {
    for (let cut = 1; cut < secret.length; cut += 1) {
      const redactor = createAgentIdentityRedactor(secret);
      const output = redactor.chunk("stdout", `\u0000a${secret.slice(0, cut)}`)
        + redactor.chunk("stdout", `${secret.slice(cut)}b`) + redactor.finish("stdout");
      expect(output).toBe(`\u0000a${HIDDEN}b`);
    }
  });
});

describe("archived native log forms", () => {
  const redactor = createAgentIdentityRedactor("fixture-agent-private-value");
  const options = { redactIdentity: redactor.redact, currentUser: { enabled: false } };
  const envelope = (text: string, credentials: unknown = { fixture: ["opaque-list-value"] }) => ({ type: "corpforge.prp.event", event: {
    schema: "corpforge.prp.event.v1", schemaVersion: 1, eventType: "item.completed", payload: { text, credentials },
  } });

  it.each([split(token, "\u0000"), split(token, "\ud800"), split("fixture-agent-private-value", "\u0000")])(
    "offers the earlier form only for verification", (text) => {
      const chunk = JSON.stringify(envelope(text));
      const earlier = `${JSON.stringify(envelope(text, HIDDEN))}\n`;
      const written = redactCanonicalNativeRunLogChunk(chunk, options);
      expect(cleaned(JSON.parse(written))).not.toContain(sanitizePostgresText(text));
      const forms = [...canonicalNativeRunLogRedactionForms(chunk, options)];
      expect(forms[0]).toBe(written);
      expect(forms).toContain(earlier);
    });

  it("computes no additional form for text without separators", () => {
    expect([...canonicalNativeRunLogRedactionForms(JSON.stringify(envelope("plain")), options)]).toHaveLength(8);
  });
});
