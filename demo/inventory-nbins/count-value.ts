/** Number text that a count-up can animate: "07", "87.3%", "+12 items". */
export type ParsedNumber = { value: number; decimals: number; prefix: string; suffix: string; pad: number };

export function parseCountValue(input: string | number, minDigits = 0): ParsedNumber | null {
  const text = String(input);
  const m = /^(\D*?)(-?\d+(?:\.(\d+))?)(.*)$/.exec(text);
  if (!m) return null;
  const [, prefix, num, frac, suffix] = m;
  // "1,234" or "1.2.3" are not one number: show them as they are.
  if (/^[.,]\d/.test(suffix)) return null;
  const intPart = num.replace(/^-/, "").split(".")[0];
  const leadingZeroPad = intPart.length > 1 && intPart.startsWith("0") ? intPart.length : 0;
  const pad = Math.max(leadingZeroPad, minDigits);
  return { value: Number(num), decimals: frac ? frac.length : 0, prefix, suffix, pad };
}

export function formatCountValue(p: ParsedNumber, v: number): string {
  let body = v.toFixed(p.decimals);
  if (p.pad) {
    const neg = body.startsWith("-");
    const [i, f] = body.replace(/^-/, "").split(".");
    body = (neg ? "-" : "") + i.padStart(p.pad, "0") + (f !== undefined ? `.${f}` : "");
  }
  return `${p.prefix}${body}${p.suffix}`;
}
