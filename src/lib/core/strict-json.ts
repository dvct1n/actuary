// Strict JSON parsing for receipt payloads: JSON.parse silently keeps the LAST of two duplicate keys, so a pasted
// payload could show {"verdict":"ok", ..., "verdict":"block"} to a human and still hash like the "block" receipt.

export class DuplicateKeyError extends SyntaxError {}

type Frame = { kind: "obj"; path: string; keys: Set<string>; expectKey: boolean; lastKey: string } | { kind: "arr"; path: string; idx: number };

/** Throws DuplicateKeyError if any object in the (syntactically valid) JSON text repeats a key. */
export function assertNoDuplicateKeys(text: string): void {
  const stack: Frame[] = [];
  const childPath = (): string => {
    const top = stack[stack.length - 1];
    if (!top) return "$";
    return top.kind === "obj" ? `${top.path}.${top.lastKey}` : `${top.path}[${top.idx}]`;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.kind === "obj" && top.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.keys.has(key)) throw new DuplicateKeyError(`Duplicate key ${JSON.stringify(key)} in ${top.path}`);
        top.keys.add(key);
        top.lastKey = key;
        top.expectKey = false;
      }
      i = j;
    } else if (ch === "{") {
      stack.push({ kind: "obj", path: childPath(), keys: new Set(), expectKey: true, lastKey: "" });
    } else if (ch === "[") {
      stack.push({ kind: "arr", path: childPath(), idx: 0 });
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top?.kind === "obj") top.expectKey = true;
      else if (top?.kind === "arr") top.idx++;
    }
  }
}

/** JSON.parse that also rejects duplicate object keys (DuplicateKeyError). Syntax errors throw as from JSON.parse. */
export function parseJsonStrict(text: string): unknown {
  const v: unknown = JSON.parse(text);
  assertNoDuplicateKeys(text);
  return v;
}
