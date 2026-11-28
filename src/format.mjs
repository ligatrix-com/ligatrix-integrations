// Terminal output helpers. Colour is used only on a terminal, and never when
// NO_COLOR is set; FORCE_COLOR turns it on for a pipe.

const CODES = { red: [31, 39], green: [32, 39], yellow: [33, 39], dim: [2, 22], bold: [1, 22] };

export function useColour({ isTTY = false, env = {} } = {}) {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "false") return true;
  return Boolean(isTTY) && env.TERM !== "dumb";
}

export function painter(enabled) {
  const paint = {};
  for (const [name, [open, close]] of Object.entries(CODES)) {
    paint[name] = enabled ? (text) => `\u001b[${open}m${text}\u001b[${close}m` : (text) => String(text);
  }
  return paint;
}

export const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

/** "first" to "tenth" in words, then 11th, 21st, 22nd... */
export function ordinal(n) {
  if (n >= 1 && n <= ORDINALS.length) return ORDINALS[n - 1];
  const teen = n % 100 >= 11 && n % 100 <= 13;
  const suffix = teen ? "th" : { 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th";
  return `${n}${suffix}`;
}
