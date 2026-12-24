const BASE = process.env["NEXT_PUBLIC_API_URL"] ?? "http://localhost:3001";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Thin fetch wrapper. `credentials: "include"` is what carries the Better Auth
 * session cookie to the API on a different origin — without it every request
 * is anonymous and the cause is invisible in the network tab.
 */
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, {
    ...init,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: unknown;
      issues?: { message?: unknown }[];
    } | null;
    // Not every failure has our { error: string } shape (proxies, auth routes),
    // and an object here would render as "[object Object]".
    const error = typeof body?.error === "string" ? body.error : undefined;
    const issue = body?.issues?.[0]?.message;
    const detail = typeof issue === "string" ? issue : undefined;
    throw new ApiError(
      res.status,
      [error, detail].filter(Boolean).join(": ") || `Request failed with ${res.status}`,
    );
  }

  return res.json() as Promise<T>;
}

// --- Response shapes the UI relies on. ------------------------------------
// Amounts are always decimal strings paired with a currency code; see
// apps/api/src/lib/json.ts for why they are never numbers.

type GroupRole = "OWNER" | "ADMIN" | "MEMBER" | "VIEWER";

interface Group {
  id: string;
  name: string;
  type: string;
  defaultCurrency: string;
  simplifyDebts: boolean;
}

interface GroupListEntry extends Group {
  memberId: string;
  role: GroupRole;
}

export interface Member {
  id: string;
  userId: string | null;
  displayName: string;
  role: GroupRole;
  defaultShareWeight: number;
  placeholder: boolean;
}

export interface GroupDetail {
  group: Group;
  viewerRole: GroupRole;
  currencyExponent: number;
  members: Member[];
}

export interface Expense {
  id: string;
  description: string;
  amount: string;
  currency: string;
  splitMethod: string;
  spentAt: string;
}

export interface MemberBalance {
  memberId: string;
  displayName: string;
  amount: string;
  currency: string;
}

export interface Transfer {
  fromMemberId: string;
  fromName: string;
  toMemberId: string;
  toName: string;
  amount: string;
  currency: string;
}

export const getGroups = () => api<{ groups: GroupListEntry[] }>("/groups");

export const getGroup = (id: string, signal?: AbortSignal) =>
  api<GroupDetail>(`/groups/${id}`, { signal });

export const getExpenses = (id: string, cursor?: string) =>
  api<{ expenses: Expense[]; nextCursor: string | null }>(
    `/groups/${id}/expenses${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
  );

export const getBalances = (id: string) =>
  api<{
    simplifyDebts: boolean;
    members: { memberId: string; displayName: string; placeholder: boolean }[];
    balances: MemberBalance[];
    transfers: Transfer[];
  }>(`/groups/${id}/balances`);

export const addGroupMember = (groupId: string, displayName: string) =>
  api<{ member: Omit<Member, "placeholder"> }>(`/groups/${groupId}/members`, {
    method: "POST",
    body: JSON.stringify({ displayName }),
  });

export const createExpense = (groupId: string, body: unknown) =>
  api<{ expense: { id: string } }>(`/groups/${groupId}/expenses`, {
    method: "POST",
    body: JSON.stringify(body),
  });

export const deleteExpense = (groupId: string, expenseId: string) =>
  api<{ deleted: true }>(`/groups/${groupId}/expenses/${expenseId}`, { method: "DELETE" });

export const recordSettlement = (groupId: string, body: unknown) =>
  api(`/groups/${groupId}/settlements`, { method: "POST", body: JSON.stringify(body) });
