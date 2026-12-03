const BASE = 'https://return-to.invalid';

// Parsed with the URL parser rather than string checks: `/\evil.example` passes
// a `//` check, but the parser reads the backslash as a slash and resolves it
// to https://evil.example. The parser also removes dot segments, so
// `/.//evil.example` resolves to the path `//evil.example`, which a browser
// reads as a protocol-relative URL; such paths are rejected too.
export function safeReturnTo(value: string | null | undefined): string {
  if (!value || !value.startsWith('/')) return '/';
  try {
    const resolved = new URL(value, BASE);
    if (resolved.origin !== BASE) return '/';
    const path = `${resolved.pathname}${resolved.search}${resolved.hash}`;
    if (path.startsWith('//') || path.startsWith('/\\')) return '/';
    return path;
  } catch {
    return '/';
  }
}
