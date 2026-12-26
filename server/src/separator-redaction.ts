import { sanitizePostgresText } from "./services/heartbeat/run-output-sanitization.js";

export interface SeparatorRedactionOptions {
  acrossSeparators?: boolean;
}

const POSSIBLE_SEPARATOR_RE = /[\u0000\ud800-\udfff]/;

export function withoutSeparators(text: string): string {
  return POSSIBLE_SEPARATOR_RE.test(text) ? sanitizePostgresText(text) : text;
}

export function offsetsWithoutSeparators(text: string): number[] {
  const offsets: number[] = [];
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
    if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      offsets.push(index, index + 1);
      index += 2;
      continue;
    }
    if (code !== 0 && (code < 0xd800 || code > 0xdfff)) offsets.push(index);
    index += 1;
  }
  return offsets;
}

export function replaceAcrossSeparators(text: string, value: string, replacement: string): string {
  const clean = withoutSeparators(text);
  if (clean === text) return value ? text.split(value).join(replacement) : text;
  const target = withoutSeparators(value);
  let start = target ? clean.indexOf(target) : -1;
  if (start < 0) return text;
  const offsets = offsetsWithoutSeparators(text);
  let result = "";
  let copiedThrough = 0;
  while (start >= 0) {
    const end = start + target.length;
    result += text.slice(copiedThrough, offsets[start]) + replacement;
    copiedThrough = offsets[end - 1]! + 1;
    start = clean.indexOf(target, end);
  }
  return result + text.slice(copiedThrough);
}

export function redactAcrossSeparators(
  text: string,
  redact: (text: string) => string,
  hidden: string,
): string {
  const clean = withoutSeparators(text);
  const redacted = redact(text);
  if (clean === text) return redacted;
  const redactedClean = redact(clean);
  if (withoutSeparators(redacted) === redactedClean) return redacted;
  return redacted === text ? redactedClean : hidden;
}
