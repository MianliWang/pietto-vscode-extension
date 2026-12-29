export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// A value as Pietto's text presentation prints it: Python's str() (null is None), with C0
// controls and DEL as \xNN and C1, separator and bidi controls as \uNNNN, so a path or message
// can neither break its line nor reorder it.
export const shown = (value: unknown) => (value === null || value === undefined ? 'None' : String(value))
  .replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, character => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
