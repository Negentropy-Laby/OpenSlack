const CONTROL_CHARACTER = /[\u0000-\u001F\u007F-\u009F]/u;

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function validSingleLineText(value: unknown, maximum: number): value is string {
  return (
    typeof value === 'string' &&
    !hasLoneSurrogate(value) &&
    codePointLength(value) <= maximum &&
    !CONTROL_CHARACTER.test(value)
  );
}

export function validMultilineText(value: unknown, maximum: number): value is string {
  if (typeof value !== 'string' || hasLoneSurrogate(value) || codePointLength(value) > maximum) {
    return false;
  }
  return ![...value].some((character) => {
    if (character === '\t' || character === '\n' || character === '\r') return false;
    return CONTROL_CHARACTER.test(character);
  });
}

export function normalizeRequiredHostId(value: unknown): string {
  if (!validSingleLineText(value, 160)) {
    throw new Error('HOST_MODULE_HOST_ID_INVALID');
  }
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new Error('HOST_MODULE_HOST_ID_INVALID');
  }
  return normalized;
}
