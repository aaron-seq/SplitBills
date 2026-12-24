"use client";

import {
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import Link from "next/link";
import { use, useEffect, useRef, useState, type RefObject } from "react";

import { Amount } from "../../../components/amount";
import { normalizeAmount } from "../../../lib/amount-input";
import {
  addGroupMember,
  ApiError,
  createExpense,
  deleteExpense,
  getBalances,
  getExpenses,
  getGroup,
  recordSettlement,
  type GroupDetail,
  type Transfer,
} from "../../../lib/api";
import { newId } from "../../../lib/new-id";

const addMemberKey = (groupId: string) => ["addGroupMember", groupId];
const deleteExpenseKey = (groupId: string) => ["deleteExpense", groupId];

function cannotViewGroup(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

/** A 4xx was refused. Anything else may have been saved before the reply was lost. */
function mayHaveSaved(error: Error) {
  return !(error instanceof ApiError && error.status < 500);
}

/**
 * A POST that failed here may still have committed, so sending the same body
 * again reuses its key and the server answers with the original row. The key is
 * dropped once it is spent: on success, or on a 409, which would otherwise
 * repeat forever (say, after deleting the row that the lost response created).
 */
function useRetrySafePost<T>(
  post: (body: object) => Promise<T>,
  refresh: () => Promise<unknown>,
  /** Per body, not just the last one: another request can come between a failure and its retry. */
  keys: RefObject<Map<string, string>>,
  onSuccess?: () => void,
) {
  return useMutation({
    mutationFn: (body: object) => {
      const request = JSON.stringify(body);
      const idempotencyKey = keys.current.get(request) ?? newId();
      keys.current.set(request, idempotencyKey);
      return post({ ...body, idempotencyKey });
    },
    onSuccess,
    onSettled: (_data, error, body) => {
      if (!error || (error instanceof ApiError && error.status === 409)) {
        keys.current.delete(JSON.stringify(body));
      }
      // On failure too: an edited retry gets a new key, so a row that was saved
      // has to be on screen before the form can be sent again. Not awaited: a
      // reload that hangs would keep the reason for the failure off the page, so
      // each button checks for itself that its list is up to date.
      void refresh();
    },
  });
}

/** What is sent to record a suggested payment. */
const paymentBody = ({ fromMemberId, toMemberId, amount, currency }: Transfer) => ({
  fromMemberId,
  toMemberId,
  amount,
  currency,
});

export default function GroupPage({ params }: { params: Promise<{ groupId: string }> }) {
  const { groupId } = use(params);
  const queryClient = useQueryClient();

  const group = useQuery({
    queryKey: ["group", groupId],
    queryFn: ({ signal }) => getGroup(groupId, signal),
    retry: (failureCount, error) => failureCount < 1 && !cannotViewGroup(error),
  });
  const expenses = useInfiniteQuery({
    queryKey: ["expenses", groupId],
    queryFn: ({ pageParam }) => getExpenses(groupId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const expenseRows = expenses.data?.pages.flatMap((page) => page.expenses) ?? [];
  const balances = useQuery({ queryKey: ["balances", groupId], queryFn: () => getBalances(groupId) });
  const addingMember = useIsMutating({ mutationKey: addMemberKey(groupId), exact: true }) > 0;

  // A failed reload keeps the old rows, and one that lost its connection waits
  // as "paused", so neither is enough to go by alone.
  const groupIsCurrent = group.fetchStatus === "idle" && !group.isError;
  const balancesAreCurrent = balances.fetchStatus === "idle" && !balances.isError;
  const expensesAreCurrent =
    expenses.fetchStatus === "idle" && !expenses.isLoadingError && !expenses.isRefetchError;

  // Returned so a deletion stays pending until the lists reload; otherwise its
  // button re-enables while the row it just deleted is still on screen.
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["expenses", groupId] }),
      queryClient.invalidateQueries({ queryKey: ["balances", groupId] }),
    ]);

  const paymentKeys = useRef(new Map<string, string>());
  const settle = useRetrySafePost(
    (body) => recordSettlement(groupId, body),
    refresh,
    paymentKeys,
  );
  // Once the balances no longer ask for a payment, its key is spent. Kept, it
  // would swallow the next payment of the same amount between the same people.
  useEffect(() => {
    if (!balances.data) return;
    const due = new Set(balances.data.transfers.map((t) => JSON.stringify(paymentBody(t))));
    for (const request of paymentKeys.current.keys()) {
      if (!due.has(request)) paymentKeys.current.delete(request);
    }
  }, [balances.data]);

  const remove = useMutation({
    mutationKey: deleteExpenseKey(groupId),
    mutationFn: (expenseId: string) => deleteExpense(groupId, expenseId),
    // Refresh on failure too: a 404 means another tab already deleted it.
    onSettled: refresh,
  });

  if (group.error && (!group.data || cannotViewGroup(group.error))) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-12">
        <p role="alert" className="text-(--color-debit) text-sm">
          {group.error.message}
        </p>
        <Link href="/groups" className="text-(--color-muted) mt-4 inline-block text-sm underline">
          Back to groups
        </Link>
      </main>
    );
  }

  const members = group.data?.members ?? [];
  const viewerRole = group.data?.viewerRole;
  const canWrite = viewerRole !== undefined && viewerRole !== "VIEWER";

  return (
    <main className="mx-auto max-w-2xl px-6 py-12">
      <Link href="/groups" className="eyebrow hover:text-(--color-muted) transition-colors">
        ← Groups
      </Link>
      <h1 className="mt-4 text-2xl font-medium tracking-tight">
        {group.data?.group.name ?? "…"}
      </h1>

      {/* Balances first. "What do I owe" is why anyone opens this screen. */}
      <section className="mt-10">
        <div className="flex items-baseline justify-between">
          <h2 className="eyebrow">Balances</h2>
          {balances.data?.simplifyDebts && (
            <span className="text-(--color-faint) text-xs">simplified</span>
          )}
        </div>

        <div className="mt-2">
          {balances.isPending && <LoadingNote what="balances" />}
          {balances.isError && (
            <LoadFailed what="balances" error={balances.error} retry={() => balances.refetch()} />
          )}
          {balances.data?.balances.length === 0 && (
            <p className="text-(--color-faint) py-4 text-sm">
              Everyone&rsquo;s square. Add an expense to change that.
            </p>
          )}
          {balances.data?.balances.map((b) => (
            <div key={`${b.memberId}-${b.currency}`} className="ledger-row">
              <span className="text-sm">{b.displayName}</span>
              <span className="ledger-leader" aria-hidden="true" />
              <span className="text-right">
                <Amount amount={b.amount} currency={b.currency} />
                <span className="text-(--color-faint) ml-2 text-xs">
                  {b.amount.startsWith("-") ? "owes" : "is owed"}
                </span>
              </span>
            </div>
          ))}
        </div>
      </section>

      {balances.data && balances.data.transfers.length > 0 && (
        <section className="border-(--color-brass-dim) bg-(--color-surface) mt-8 rounded-(--radius-lg) border p-5">
          <h2 className="eyebrow text-(--color-brass)">Settle up</h2>
          <p className="text-(--color-muted) mt-2 text-sm">
            {balances.data.transfers.length === 1
              ? "One payment clears the group."
              : `${balances.data.transfers.length} payments clear the group.`}
          </p>
          <div className="mt-3">
            {balances.data.transfers.map((t, i) => (
              <div key={i} className="ledger-row">
                <span className="text-sm">
                  {t.fromName} <span className="text-(--color-faint)">pays</span> {t.toName}
                </span>
                <span className="ledger-leader" aria-hidden="true" />
                <span className="flex items-center gap-3">
                  <Amount amount={t.amount} currency={t.currency} tone="neutral" />
                  <button
                    onClick={() => settle.mutate(paymentBody(t))}
                    // A balance that has not reloaded may still suggest a payment
                    // that is already recorded, and nothing here can undo one.
                    disabled={settle.isPending || !balancesAreCurrent}
                    className="border-(--color-line-bright) hover:border-(--color-brass) hover:text-(--color-brass) rounded-(--radius-sm) border px-2 py-1 text-xs transition-colors disabled:opacity-40"
                  >
                    Record
                  </button>
                </span>
              </div>
            ))}
          </div>
          {settle.error && (
            <p role="alert" className="text-(--color-debit) mt-2 text-sm">
              {!mayHaveSaved(settle.error)
                ? `Could not record the payment. ${settle.error.message}`
                : balancesAreCurrent
                  ? "No reply from the server. A payment that is no longer listed above was recorded; one that still is can be recorded again."
                  : "No reply from the server, so this payment may already be recorded. The balances have not reloaded yet, so Record stays off until they have."}
            </p>
          )}
          {settle.isPaused && <OfflineNote what="payment" />}
        </section>
      )}

      {(viewerRole === "OWNER" || viewerRole === "ADMIN") && (
        <AddMember key={groupId} groupId={groupId} namesAreCurrent={groupIsCurrent} />
      )}
      {group.isRefetchError && (
        <p role="alert" className="text-(--color-debit) mt-3 text-sm">
          Could not refresh group details. {group.error.message}
        </p>
      )}

      {group.data && (
        <AddExpense
          groupId={groupId}
          currency={group.data.group.defaultCurrency}
          exponent={group.data.currencyExponent}
          members={members}
          addingMember={addingMember}
          shownExpenseIds={expenseRows.map((e) => e.id)}
          listIsCurrent={expensesAreCurrent}
          refresh={refresh}
        />
      )}

      <section className="mt-12">
        <h2 className="eyebrow">Expenses</h2>
        <div className="mt-2">
          {expenses.isPending && <LoadingNote what="expenses" />}
          {expenses.isError && !expenses.isFetchNextPageError && (
            <LoadFailed what="expenses" error={expenses.error} retry={() => expenses.refetch()} />
          )}
          {expenses.isSuccess && expenseRows.length === 0 && (
            <p className="text-(--color-faint) py-4 text-sm">Nothing recorded yet.</p>
          )}
          {expenseRows.map((e) => (
            <div key={e.id} className="ledger-row">
              <span className="text-sm">{e.description}</span>
              <span className="ledger-leader" aria-hidden="true" />
              <span className="flex items-center gap-3">
                <Amount amount={e.amount} currency={e.currency} tone="neutral" />
                {canWrite && (
                  <button
                    onClick={() => {
                      // The cache, not isPending: a double click's second event can
                      // arrive before the re-render that disables this button.
                      if (queryClient.isMutating({ mutationKey: deleteExpenseKey(groupId) })) return;
                      // No undo in the browser yet, so the confirm is the only safety net.
                      const label = `${e.description} (${e.currency} ${e.amount})`;
                      if (window.confirm(`Delete ${label}? This cannot be undone here.`)) {
                        remove.mutate(e.id);
                      }
                    }}
                    disabled={remove.isPending}
                    aria-label={`Delete ${e.description}`}
                    className="border-(--color-line-bright) hover:border-(--color-debit) hover:text-(--color-debit) rounded-(--radius-sm) border px-2 py-1 text-xs transition-colors disabled:opacity-40"
                  >
                    Delete
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
        {remove.error && (
          <p role="alert" className="text-(--color-debit) mt-2 text-sm">
            {remove.error instanceof ApiError && remove.error.status === 404
              ? "That expense was already deleted."
              : `Could not delete the expense. ${remove.error.message}`}
          </p>
        )}
        {remove.isPaused && <OfflineNote what="deletion" />}
        {expenses.isFetchNextPageError && (
          <LoadFailed
            what="older expenses"
            error={expenses.error}
            retry={() => expenses.fetchNextPage()}
          />
        )}
        {expenses.hasNextPage && (
          <button
            onClick={() => void expenses.fetchNextPage()}
            // Any fetch, not just this one: fetchNextPage cancels an in-flight
            // refresh, which would leave pre-write rows on screen.
            disabled={expenses.isFetching}
            className="border-(--color-line-bright) hover:border-(--color-brass) hover:text-(--color-brass) rounded-(--radius) mt-4 border px-4 py-2 text-sm transition-colors disabled:opacity-40"
          >
            {expenses.isFetchingNextPage ? "Loading older expenses…" : "Show older expenses"}
          </button>
        )}
      </section>
    </main>
  );
}

function LoadingNote({ what }: { what: string }) {
  return (
    <p role="status" className="text-(--color-faint) py-4 text-sm">
      Loading {what}…
    </p>
  );
}

/** TanStack Query holds a request made offline and sends it later, without an error. */
function OfflineNote({ what }: { what: string }) {
  return (
    <p role="status" className="text-(--color-muted) mt-2 text-sm">
      You&rsquo;re offline. This {what} will be sent when you&rsquo;re back online, if this page is
      still open.
    </p>
  );
}

function LoadFailed({ what, error, retry }: { what: string; error: Error; retry: () => void }) {
  return (
    <p role="alert" className="text-(--color-debit) py-4 text-sm">
      Could not load {what}. {error.message}{" "}
      <button onClick={retry} className="underline">
        Retry
      </button>
    </p>
  );
}

function AddMember({ groupId, namesAreCurrent }: { groupId: string; namesAreCurrent: boolean }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const displayName = name.trim();
  const nameTooLong = displayName.length > 120;
  const add = useMutation({
    mutationKey: addMemberKey(groupId),
    mutationFn: (displayName: string) => addGroupMember(groupId, displayName),
    retry: false,
    onSuccess: async ({ member }) => {
      const queryKey = ["group", groupId];
      await queryClient.cancelQueries({ queryKey, exact: true });
      if (cannotViewGroup(queryClient.getQueryState(queryKey)?.error)) return;
      const { id, userId, displayName, role, defaultShareWeight } = member;
      queryClient.setQueryData<GroupDetail>(queryKey, (detail) => {
        if (!detail || detail.members.some((entry) => entry.id === id)) return detail;
        return {
          ...detail,
          members: [
            ...detail.members,
            { id, userId, displayName, role, defaultShareWeight, placeholder: userId === null },
          ],
        };
      });
      setName("");
      void queryClient.invalidateQueries({ queryKey, exact: true });
    },
    // ponytail: shows a member whose reply was lost, but cannot stop a repeat.
    // An idempotency key on the endpoint would, and needs a schema column.
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: ["group", groupId], exact: true });
    },
  });
  // They may be saved already, and the names on screen can't show it yet.
  const unsure = add.isError && mayHaveSaved(add.error) && !namesAreCurrent;

  return (
    <section className="border-(--color-line) mt-10 border-t pt-8">
      <h2 className="eyebrow">Members</h2>
      <form
        className="mt-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (displayName && !nameTooLong && !add.isPending && !unsure) add.mutate(displayName);
        }}
      >
        <label htmlFor="member-name" className="text-sm">
          Member name
        </label>
        <div className="mt-2 flex flex-wrap gap-2">
          <input
            id="member-name"
            value={name}
            onChange={(e) => {
              if (add.isSuccess || add.isError) add.reset();
              setName(e.target.value);
            }}
            required
            disabled={add.isPending}
            aria-invalid={nameTooLong}
            aria-describedby={nameTooLong ? "member-name-error" : undefined}
            className={fieldClass + " flex-1 min-w-40"}
          />
          <button
            type="submit"
            disabled={add.isPending || unsure || !displayName || nameTooLong}
            className="border-(--color-line-bright) hover:border-(--color-brass) hover:text-(--color-brass) rounded-(--radius) border px-4 py-2 text-sm transition-colors disabled:opacity-40"
          >
            Add member
          </button>
        </div>
      </form>
      {nameTooLong && (
        <p id="member-name-error" className="text-(--color-debit) mt-2 text-sm">
          Enter a name with 120 characters or fewer.
        </p>
      )}
      {add.error && (
        <p role="alert" className="text-(--color-debit) mt-2 text-sm">
          {!mayHaveSaved(add.error)
            ? `Could not add member. ${add.error.message}`
            : unsure
              ? "No reply from the server, so this person may already be added. The names have not reloaded yet, so wait for them before trying again."
              : "No reply from the server, so this person may already be added. Check the names under Shared by before trying again."}
        </p>
      )}
      <p role="status" className="text-(--color-muted) mt-2 text-sm">
        {add.isPending && !add.isPaused ? "Adding member…" : add.isSuccess && "Member added."}
      </p>
      {add.isPaused && <OfflineNote what="person" />}
    </section>
  );
}

/**
 * Equal split only in this slice; the other four methods use the same endpoint.
 * Only member ids are sent: the server computes every share.
 */
function AddExpense({
  groupId,
  currency,
  exponent,
  members,
  addingMember,
  shownExpenseIds,
  listIsCurrent,
  refresh,
}: {
  groupId: string;
  currency: string;
  exponent: number;
  members: { id: string; displayName: string }[];
  addingMember: boolean;
  shownExpenseIds: string[];
  listIsCurrent: boolean;
  refresh: () => Promise<unknown>;
}) {
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [payerId, setPayerId] = useState("");
  // Track who is left out, not who is in, so members added later are included.
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  // The server answered with a row already on screen: the key of an earlier lost
  // reply was reused. Say so, or a real second expense would vanish silently.
  const [alreadySaved, setAlreadySaved] = useState(false);
  const selectedPayer = payerId || members[0]?.id || "";
  const participants = members.filter((member) => !excluded.has(member.id));

  const add = useRetrySafePost(
    (body) => createExpense(groupId, body),
    refresh,
    useRef(new Map<string, string>()),
    () => {
      setDescription("");
      setAmount("");
      setExcluded(new Set());
    },
  );
  // It may be saved already, and the list can't show it yet. Changed and sent
  // now, it could be stored twice.
  const unsure = add.isError && mayHaveSaved(add.error) && !listIsCurrent;

  if (members.length === 0) return null;

  return (
    <section className="border-(--color-line) mt-10 border-t pt-8">
      <h2 className="eyebrow">Add an expense</h2>
      <form
        className="mt-3 flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (addingMember || add.isPending || unsure || participants.length === 0) return;
          const total = normalizeAmount(amount);
          add.mutate(
            {
              description,
              amount: total,
              currency,
              splitMethod: "EQUAL",
              payers: [{ memberId: selectedPayer, amount: total }],
              participants: participants.map((member) => ({ memberId: member.id })),
            },
            // The ids shown at submit: a list that reloads before a slow reply
            // would already hold a genuinely new row.
            { onSuccess: ({ expense }) => setAlreadySaved(shownExpenseIds.includes(expense.id)) },
          );
        }}
      >
        <input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Dinner"
          required
          className={fieldClass + " flex-1 min-w-40"}
        />
        <input
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder={exponent > 0 ? `42.${"0".repeat(exponent)}` : "42"}
          inputMode="decimal"
          aria-label={`Amount in ${currency}`}
          required
          className={fieldClass + " tabular w-28"}
        />
        <select
          value={selectedPayer}
          onChange={(e) => setPayerId(e.target.value)}
          className={fieldClass}
          aria-label="Who paid"
        >
          {members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.displayName} paid
            </option>
          ))}
        </select>
        <fieldset className="w-full">
          <legend className="text-(--color-muted) text-xs">Shared by</legend>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            {members.map((m) => (
              <label key={m.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={!excluded.has(m.id)}
                  onChange={(e) => {
                    const next = new Set(excluded);
                    if (e.target.checked) next.delete(m.id);
                    else next.add(m.id);
                    setExcluded(next);
                  }}
                />
                {m.displayName}
              </label>
            ))}
          </div>
        </fieldset>
        <button
          type="submit"
          disabled={add.isPending || unsure || addingMember || participants.length === 0}
          className="border-(--color-line-bright) hover:border-(--color-brass) hover:text-(--color-brass) rounded-(--radius) border px-4 py-2 text-sm transition-colors disabled:opacity-40"
        >
          Add
        </button>
      </form>

      {add.error && (
        <p role="alert" className="text-(--color-debit) mt-2 text-sm">
          {!mayHaveSaved(add.error)
            ? add.error.message
            : unsure
              ? "No reply from the server, so this expense may already be saved. The list below has not reloaded yet, so wait for it before trying again."
              : "No reply from the server, so this expense may already be saved. Check the list below before changing it and trying again."}
        </p>
      )}
      {add.isPaused && <OfflineNote what="expense" />}
      {add.isSuccess && alreadySaved && (
        <p role="status" className="text-(--color-muted) mt-2 text-sm">
          This expense was already saved, so it was not added twice. If this is another one, add it
          again.
        </p>
      )}
      {participants.length === 0 ? (
        <p role="alert" className="text-(--color-debit) mt-2 text-sm">
          Choose at least one member who shared this expense.
        </p>
      ) : (
        <p className="text-(--color-faint) mt-2 text-xs">
          Split equally between {participants.length} of {members.length} members.
        </p>
      )}
    </section>
  );
}

const fieldClass =
  "rounded-(--radius) border border-(--color-line) bg-(--color-surface) px-3 py-2 text-sm outline-none transition-colors focus:border-(--color-line-bright)";
