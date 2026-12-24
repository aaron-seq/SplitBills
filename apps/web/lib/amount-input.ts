/**
 * What someone typed, in the form the API takes: digits and a decimal point.
 *
 * Phones show the decimal key of their own region, so in much of the world the
 * amount field offers a comma and no point. Only text with one clear meaning is
 * changed. "1,234" can be a thousand or one and a bit, so it goes to the server
 * as typed and is refused there: asking again beats recording the wrong amount.
 */
export function normalizeAmount(input: string): string {
  const typed = input.trim();
  const match = /^(-?)(\d*)([.,])(\d*)$/.exec(typed);
  if (!match) return typed;

  const [, sign, whole = "", mark, fraction = ""] = match;
  if (whole === "" && fraction === "") return typed;
  // Nobody writes a thousands separator after a lone zero, so "0,500" is clear.
  if (mark === "," && fraction.length === 3 && !/^0*$/.test(whole)) return typed;

  return `${sign}${whole || "0"}${fraction && `.${fraction}`}`;
}
