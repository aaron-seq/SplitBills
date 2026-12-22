# Browser workflow brief and evidence

Updated 2026-12-05. Local verification passed for milestones 3 and 4. [Issue #12](https://github.com/aaron-seq/SplitBills/issues/12) · [Milestone 3](https://github.com/aaron-seq/SplitBills/milestone/3) · [Milestone 4](https://github.com/aaron-seq/SplitBills/milestone/4) · [Roadmap](../IMPLEMENTATION_PLAN.md)

## Product brief

When one person pays a shared bill, the group organizer needs to enter who shared it, see what each person owes, and record the resulting payment. A new browser user can sign up and create a group but stops at adding the second person. The API supports this step. [Baseline walkthrough](https://github.com/aaron-seq/SplitBills/issues/12)

Add a name-only member form to group details for owners and admins. Trim names and reject empty input, surface errors, and make the added person available for the next split. Return the caller’s existing membership role with group details, avoiding a separate session or group list request, and reuse the existing member endpoint and server authorization. [Member API](https://github.com/aaron-seq/SplitBills/blob/ec0b7a8693ae5b849e6918121f193badafffad2b/apps/api/src/routes/groups.ts#L121-L203)

**Success** requires a fresh browser session to sign up, create a group, and add a second person by name. The organizer records USD 10.00 paid by the organizer and split equally across both people. The second person owes exactly USD 5.00. Recording that suggested external payment clears the outstanding balances and transfer, including after reload. Also verify allowed and denied roles, name validation, and use in an existing group. The milestone requires integrated checks, updated usage docs and maintainer acceptance. [Acceptance criteria](https://github.com/aaron-seq/SplitBills/issues/12) · [Milestone exit](https://github.com/aaron-seq/SplitBills/milestone/3)

**Non-goals** are invitations, account claiming, money movement, new split methods, provider or AI integration, and changes to the Sites workspace. The change needs only the current member write and group detail role. It requires no ledger, database schema or dependency changes.

**Change budget.** Three application files and one existing integration test, plus usage and tracking docs; the draft met it. Reverting the patch rolls back the UI and additive role field; previously recorded members remain valid.

## Claims and gaps

| Evidence grade | Claim | Limit or next check |
| --- | --- | --- |
| Observed locally | On Nov 20, a synthetic signup and group creation succeeded in loopback Chromium with PostgreSQL 17. The group had only its creator and offered no Add member control. The relevant browser source matches public `ec0b7a8`. [Issue #12](https://github.com/aaron-seq/SplitBills/issues/12) · [Group creation](https://github.com/aaron-seq/SplitBills/blob/ec0b7a8693ae5b849e6918121f193badafffad2b/apps/web/app/groups/page.tsx#L18-L25) · [Group details](https://github.com/aaron-seq/SplitBills/blob/ec0b7a8693ae5b849e6918121f193badafffad2b/apps/web/app/groups/%5BgroupId%5D/page.tsx#L47-L145) | P1 because the missing step blocks the primary browser workflow. Adoption and completion rates are unknown. |
| Observed locally and source reviewed | In Chromium, a disposable group with 51 synthetic expenses written through the API showed only the newest 50 and offered no paging control. [#13](https://github.com/aaron-seq/SplitBills/issues/13) · [Expense request](https://github.com/aaron-seq/SplitBills/blob/ec0b7a8693ae5b849e6918121f193badafffad2b/apps/web/lib/api.ts#L88-L89) · [Expense list](https://github.com/aaron-seq/SplitBills/blob/ec0b7a8693ae5b849e6918121f193badafffad2b/apps/web/app/groups/%5BgroupId%5D/page.tsx#L129-L142) | P2. Follow browser milestone review and compatible API cursor work. [#5](https://github.com/aaron-seq/SplitBills/issues/5) |
| Observed locally and source reviewed | In the same Chromium check, a USD 10.00 charge and a USD −10.00 refund displayed the same amount in expense history. The neutral amount renderer removes the minus sign. [#14](https://github.com/aaron-seq/SplitBills/issues/14) · [Amount renderer](https://github.com/aaron-seq/SplitBills/blob/ec0b7a8693ae5b849e6918121f193badafffad2b/apps/web/components/amount.tsx#L19-L38) | P2. Follow the #12 walkthrough and verify signs without changing the ledger. [#12](https://github.com/aaron-seq/SplitBills/issues/12) |
| Published category usage | Spliit’s maintainer reported nearly 15,000 groups and 162,000 expenses as of Oct 14, 2024. [Spliit usage report](https://spliit.app/blog/spliit-by-the-stats-usage-costs-donations#what-do-people-do-on-spliit) | Historical, self-reported use of another product. Current SplitBills demand is unknown. |
| Published capabilities | Spliit lists group sharing, participant selection and reimbursements. SplitPro documents group expenses, detailed balances and corrections. Spliit Cloud lists account-bound groups and multiple payers. [Spliit](https://github.com/spliit-app/spliit#features) · [SplitPro](https://github.com/oss-apps/split-pro#core-features) · [Spliit Cloud](https://github.com/antonio-ivanovski/spliit-cloud#features) | These are maintainers’ descriptions. No competitor walkthrough was run for this decision. |
| Reported user requests | Users in two other projects describe splitting one purchase across multiple payers by entering separate expenses or recording additional transfers. [Spliit #14](https://github.com/spliit-app/spliit/issues/14) · [SplitPro #633](https://github.com/oss-apps/split-pro/issues/633) | A signal for follow-up with SplitBills organizers. Frequency, severity and selection needs remain unknown. |

## Segments and jobs

| Segment | Job | Evidence |
| --- | --- | --- |
| Self-hosted group organizer | Name the people who shared a bill, see exact obligations, and close the balance after payment. | Direct evidence for where the workflow stops. Trips, households and one-off groups are plausible contexts whose demand still needs validation. [Issue #12](https://github.com/aaron-seq/SplitBills/issues/12) · [Spliit usage report](https://spliit.app/blog/spliit-by-the-stats-usage-costs-donations) |
| Person included in a group | Have their share tracked without an account. | The existing member design supports this. Participant preferences about accounts and access remain untested. [Member design](../adr/0004-expenses-reference-group-members.md) |
| Organizer handling a more complex bill | Enter several payer contributions or choose which people shared the expense. | Multiple-payer friction is reported for other tools. Selection has feature precedent. SplitBills organizer demand remains a hypothesis. [Spliit #14](https://github.com/spliit-app/spliit/issues/14) · [SplitPro #633](https://github.com/oss-apps/split-pro/issues/633) · [Spliit selection](https://github.com/spliit-app/spliit#features) |

## Candidate decisions

| Candidate | Strongest case or concern | Decision |
| --- | --- | --- |
| Add by name on the group page | Covers new and existing groups through the current authorization. Organizers take an extra step after creation. | **Now.** Restore the primary browser workflow. Reuse the group detail read and member write. [#12](https://github.com/aaron-seq/SplitBills/issues/12) |
| Add names during group creation | Could reduce steps for the first expense. A creation-only form leaves existing groups without an add action. | **Defer.** Revisit only if the post-creation step causes observed friction. [Existing create group form](https://github.com/aaron-seq/SplitBills/blob/ec0b7a8693ae5b849e6918121f193badafffad2b/apps/web/app/groups/page.tsx#L18-L25) |
| Participant selection | Since #12, groups can have three or more people, so an all-member split records any partly shared bill wrong. The API already checks members and recomputes shares; the browser sends ids only. | **Now** (Dec 5, overturning the earlier bundled Later). The concern about validating amounts applies only to multiple payers. [#23](https://github.com/aaron-seq/SplitBills/issues/23) · [Spliit selection](https://github.com/spliit-app/spliit#features) |
| Multiple payers | One expense per payer is a workaround. The UI must check payer amounts against the total. | **Later.** Confirm with organizers which cases recur. [Spliit #14](https://github.com/spliit-app/spliit/issues/14) · [SplitPro #633](https://github.com/oss-apps/split-pro/issues/633) |
| Delete an expense | The browser had no way to correct a mistake. Soft delete, snapshot and activity entry already exist and are integration-tested. No browser undo, so a confirm is required. | **Now** (Dec 5). [#22](https://github.com/aaron-seq/SplitBills/issues/22) · [Spliit #102 confirm-before-delete](https://github.com/spliit-app/spliit/issues/102) |
| Expense edits and restore | Delete and re-enter covers corrections. Edit needs a new route, a version check and a snapshot; other trackers show edits attract bugs. | **Later.** Gather correction examples first. [SplitPro activity](https://github.com/oss-apps/split-pro#core-features) |
| Per-expense currency | Strong outside demand. There is no FX conversion, so mixed currencies never net. | **Next.** [#24](https://github.com/aaron-seq/SplitBills/issues/24) · [Spliit #53](https://github.com/spliit-app/spliit/issues/53) |
| Void a settlement; sign out | Record is one click with no undo; sessions last 30 days with no sign-out. Void needs a new route. | **Next.** [#25](https://github.com/aaron-seq/SplitBills/issues/25) · [#26](https://github.com/aaron-seq/SplitBills/issues/26) |
| Split preview / extra-cent display | At most one minor unit per expense. A preview would need share maths in the browser or a new dependency. | **Rejected.** ADR 0002 corrected to stop claiming it. |
| Provider and AI features | Could reduce data entry. They introduce new dependencies and do not resolve the confirmed block. | **Out of scope for this milestone.** Revisit with a demonstrated organizer need and verified provider behavior. [Browser milestone](https://github.com/aaron-seq/SplitBills/milestone/3) |

## Validation status

Observed browser results cover local Chromium and disposable PostgreSQL 17 data.

| Check | Status |
| --- | --- |
| Baseline browser walkthrough | Reproduced on Nov 20. Signup and group creation worked. Adding the second person stopped at the browser UI. [Issue #12](https://github.com/aaron-seq/SplitBills/issues/12) |
| Browser split and settlement after the change | Production web build, loopback Hono API and a new disposable PostgreSQL database. Chromium at 390px: signup, existing group, trimmed name, 120-character limit, simulated failed add + manual recovery, blocked overlapping expense submission, exact displayed payer and participant IDs, USD 5.00 suggestion, and zero balances after reload. |
| Fresh persona walkthrough | A second agent followed the user guide in a clean 390px Chromium session. Keyboard entry, correct payment direction and amount, zero balances and persisted expense all passed. The amount field relies on a placeholder. Recording a payment is confirmed by the cleared balance. The owner path was exercised. |
| Native integration and workspace checks | Passed ([latest validation](../engineering-evidence.md#latest-validation)). Integration checks returned owner/admin/member/viewer roles, persisted same-name seats with distinct IDs, and existing write rules. |
| Milestone 4 walkthrough (Dec 5) | A fresh agent followed the README in 390px Chromium against a production build, a loopback API with a mail key set, and disposable PostgreSQL. Checks passed for choose who shared, delete, older history, refund sign, KWD placeholder and recording, readable errors with retry, visible theme colours, and sign-up. A double click sent two deletes; this was fixed and rechecked with one DELETE per double click. Persona notes: viewers still see Add and Record ([#21](https://github.com/aaron-seq/SplitBills/issues/21)); the comma error does not say to use a dot; the amount field has no visible currency label. |

Browser runs used Playwright 1.64.1 Chromium. The [local usage steps](../../README.md#split-a-bill) and [database test setup](../../CONTRIBUTING.md#database-tests) reproduce the principal outcomes. Full Compose, Safari/Firefox and formal accessibility testing were not run, and no hosted or production data was tested. An automated source review of role display, input bounds, cache behavior and the submitted split roster found two cache/ordering issues, both fixed and rechecked.
