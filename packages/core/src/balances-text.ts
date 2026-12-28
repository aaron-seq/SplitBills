/**
 * Plain-text settle-up summary for pasting into any chat.
 *
 * Takes the API's JSON shape, where amounts are decimal strings paired with a
 * currency. The strings are joined as-is — never parsed — so no float ever
 * touches the money. Sign convention matches the rest of the codebase:
 * negative means the member owes, positive means they are owed.
 */

export interface TextBalance {
  displayName: string;
  /** Signed decimal string, e.g. "-12.50". */
  amount: string;
  currency: string;
}

export interface TextTransfer {
  fromName: string;
  toName: string;
  /** Unsigned decimal string, e.g. "12.50". */
  amount: string;
  currency: string;
}

export function balancesAsText(
  groupName: string,
  balances: readonly TextBalance[],
  transfers: readonly TextTransfer[],
): string {
  const lines = [groupName];
  for (const t of transfers) {
    lines.push(`${t.fromName} pays ${t.toName} ${t.currency} ${t.amount}`);
  }
  if (balances.length > 0) {
    lines.push("");
    for (const b of balances) {
      const owes = b.amount.startsWith("-");
      // The word carries the sign, so the amount itself is shown unsigned.
      const amount = owes ? b.amount.slice(1) : b.amount;
      lines.push(
        `${b.displayName} ${owes ? "owes" : "is owed"} ${b.currency} ${amount}`,
      );
    }
  }
  return lines.join("\n");
}
