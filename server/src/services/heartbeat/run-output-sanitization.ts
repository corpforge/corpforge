export function sanitizePostgresText(text: string): string {
  if (text.length === 0) return text;
  let result = "";
  let lastIndex = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0) {
      result += text.slice(lastIndex, i);
      lastIndex = i + 1;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        result += text.slice(lastIndex, i);
        lastIndex = i + 1;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += text.slice(lastIndex, i);
      lastIndex = i + 1;
    }
  }
  if (lastIndex === 0) return text;
  return result + text.slice(lastIndex);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizePostgresValueInner(
  value: unknown,
  seen: WeakMap<object, unknown>,
): unknown {
  if (typeof value === "string") return sanitizePostgresText(value);
  if (value === null || typeof value !== "object") return value;
  const cached = seen.get(value);
  if (cached !== undefined) return cached;
  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    seen.set(value, out);
    let changed = false;
    for (let i = 0; i < value.length; i += 1) {
      const next = sanitizePostgresValueInner(value[i], seen);
      out[i] = next;
      if (next !== value[i]) changed = true;
    }
    if (!changed) {
      seen.set(value, value);
      return value;
    }
    return out;
  }
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  let changed = false;
  for (const [key, entry] of Object.entries(value)) {
    const cleanKey = sanitizePostgresText(key);
    const cleanEntry = sanitizePostgresValueInner(entry, seen);
    if (cleanKey !== key || cleanEntry !== entry) changed = true;
    Object.defineProperty(out, cleanKey, {
      value: cleanEntry,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (!changed) {
    seen.set(value, value);
    return value;
  }
  return out;
}

export function sanitizePostgresValue<T>(value: T): T {
  if (typeof value === "string") return sanitizePostgresText(value) as T;
  if (value === null || typeof value !== "object") return value;
  return sanitizePostgresValueInner(value, new WeakMap()) as T;
}
