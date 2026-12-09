# Pick & Print: print progress you can read — 2026-12-09 (CU-1248uf4cnuv)

From the 3-12 recording: rows read "Ready" while their Print still said 15/26 (~50 s), "Buying… x/25" on a 26-box row, "Waiting for printer… 0/26" for 75 s without a sign, and no summary after "All picked & labeled".

- A pre-staged row says "Ready" only when every bought label is attached in the ERP; until then a grey "Preparing 15/26" (spinner), and "Bought" while the ERP's status cannot be read (`readyBadge`). Print stays clickable as before (the ERP waits for late labels itself). The spinner stops when the batch's poll pauses (two minutes without a new label): "Preparing 25/26 · still waiting for the ERP, you can print anyway". "Bought" has no spinner.
- "Buying… 16/26 labels" counts labels (boxes), the unit of the row's total and its Print, over what this purchase run buys (a Retry: only the missing ones); the tooltip names orders and labels (`buyingCount`). The 25 on 3-12 was the number of shipments in a 26-box row with a two-box order.
- A row waiting for the printer shows its seconds since Print, and after 15 s without a confirmed label "the printer confirms the stack at once" (`waitingNote`). Cause, ERP side: `run_print_batch` waits for PrintNode's done on every job of the batch, then stamps `printed_at` per shipment and only then mirrors it to Karrio, so the popup's count jumps from 0 to N in one go. No poll change.
- Once every row is ticked, a green line sums the run ("33 orders · 34/34 labels printed", plus failed rows, rows never printed, labels skipped; `runSummary`/`runSummaryText`) and the closing toast "Pick & Print run confirmed" carries it.
- With karrio_shipping's `sent_to_printer` in `print_batch_status` (same ClickUp task), a waiting row that printed as an ERP batch also says "ERP collecting labels" (batch Queued) or "sent 26/26" (labels already handed to PrintNode); its batch is polled with the others (one status call every 5 s for all) until the ERP reports Printed or Failed (`printerStage`, `batchesToPoll`). Against an older ERP only "sent x/N" stays away; "ERP collecting labels" (batch Queued) shows there too. The batch's "no news for two minutes" pause also counts a newly sent label as news.
- Pre-stage earlier: on the Today view, once Needs Attention is 0 and all of today's orders are on the page (nothing selected, no bulk action, pre-staging on), a banner says "No addresses to fix. Pre-stage today's labels now?" (`PrestageSuggestion` in `packages/ui/components/prestage-suggestion.tsx`, rule `shouldSuggestPrestage`). Its one button opens Pick & Print over the page and starts "Pre-stage labels" there (`autoStartPrestage`, once per opening). Nothing is bought without that click; buying automatically is a product decision left open. The banner also stays away while a row of today has the ERP's "Error" or "Address Error" (`hasErpError`; those rows are not in Needs Attention and a run breaks off at them), and its button leaves such rows out. A second "Pre-stage labels" start while a run is busy is refused (`runningRef`); under StrictMode (dev) the remount clears the stop flag, so an auto-started run is not stopped after its first row.
- Print again on a Failed batch follows the batch again (poll resumed, snapshot back to Queued, `reprintSnapshot`). The run summary counts what a red row is known to have printed (its labels minus purchases to retry, labels the printer never confirmed and labels the ERP skipped).
- No server or relay change (the status relay forwards the answer as is); no new dependency. Release order: none required; the "sent" count shows once the ERP half is live. Diagram: no flow change.
- Not seen in a browser; helpers covered in `packages/ui/tests/picklist.test.ts`.

# Pick & Print: why a label was skipped, in the popup — 2026-12-01 (CU-1248uf4aup8)

- After Print on a batched row (plain or pre-staged) the popup asks the batch's status while it waits for the printer (after each confirmation, else every 15 s, once more before a verdict): a label the ERP Skipped is no longer waited for or blamed on the printer. The row reads "48 labels printed" + "1 skipped" (amber), and a notice above the list ("1 label not printed — the ERP skipped it", "BAM-01: 48 printed, 1 skipped", "<order number> — <the ERP's note>") stays until the popup is closed. Purchases the row released as failed itself are not listed (its Retry names them). The note is shown as the ERP wrote it (English), not translated. Needs karrio_shipping's `note` in `print_batch_status` (same ClickUp task); against an older ERP nothing is called skipped and the popup behaves as before. No server or relay change, no new dependency. Release order: none required.
- Review round 1: only bought labels can count as skipped, and only when the ERP says the label comes out nowhere (`printed_elsewhere: false`, karrio_shipping same task). A label printed before or moved to another batch is waited for and counted printed as before; a purchase released as failed is never dropped from the wait (it may print on its own; dropping it would offer a Retry over paper that came out). Nothing is recognised by the note's wording. Status asks per waiting row: one at the first confirmation, then at most every 15 s, plus one right before the verdict, none after it.
- Review round 2: a dropped label keeps the order number and note it was dropped with (`skipWatcher` in `picklist.ts`), so the notice and the row's count always name the same labels, even when a later status says the label moved or printed after all. A failed or slow status ask drops nothing and is asked again later.
- Not seen in a browser; the wait, the skip lookup and the list are covered in `packages/ui/tests/picklist.test.ts`. Diagram: the order-chain diagram names the status poll, not its fields or the popup's contents; nothing to update.

# Pick & Print: no silent release of unbought labels — 2026-12-01 (CU-1248uf4atwx)

30-11: a Stop after 49 of a 54-box stack left 5 labels never bought; the row's Print released them as failed and 48 labels came out with no warning.

- A ready row's Print now asks first when labels of it were never bought or failed (after a fresh batch status, so a label the ERP holds after all counts as bought): the order numbers, why (never bought / purchase failed), and "Buy them first" (the row's Retry into the same batch), "Print without these N" or Cancel. A batch found again after a reload asks too, without the Retry.
- The row says so until then: "N not bought" in amber, the row tinted amber; a batch found again shows "N without a label".
- Failed and never-attempted purchases stay apart per row; a purchase that failed once stays failed when a stopped Retry never reaches it again.
- The release sends `not_attempted_ids` next to `failed_ids`, which keeps them too (pre-staged rows only; a plain Print's release is byte for byte the old body). The relay (`ERPPrintBatchRelease`, `run_erp_print_batch_release`) forwards it only when sent.
- Release order: none required. Frappe passes a whitelisted method only the arguments it declares, so an ERP without karrio_shipping's `not_attempted_ids` ignores the key and still skips them through `failed_ids`. The split only shows in the ERP once karrio_shipping (same ClickUp task) is live.
- Diagram status: **diagram nog bijwerken: Pick & Print**.

# Pick & Print: pre-staged labels — 2026-11-26 (CU-1248uf49kw6)

"Labels klaarzetten": the Pick & Print popup can buy every row up front into pre-staged ERP print batches that print nothing yet; each row's own Print then only releases its batch, so the stack's labels come out in seconds. The ERP side (karrio_shipping, same ClickUp task) owns the batches and the safety net.

- Added: `prestaged`/`row_label` forwarding on `POST /v1/erp/print-batches` (a plain open stays byte for byte the old payload), new read-only `POST /v1/erp/print-batches/status` (`erp-print-batch-status`), dashboard flag mirror `btn_prestage_labels`, the popup's run/Stop/Retry/ready-row Print, a "Pre-staged earlier" section and a "Pre-staged rows" button (Today, empty selection) for rows found again after a reload, and a "Resolved addresses" section (metadata `address_resolved_at`) packed last.
- Flag `btn_prestage_labels` is OFF by default; the button needs `btn_print_batch` too. With it off every existing Print path behaves as before.
- Release order: deploy the ERP (karrio_shipping, needs `migrate` for the new batch fields) BEFORE this Karrio change, then switch the flag on in the ERP. Against an older ERP the flag stays off; if an ERP does not answer `prestaged: true`, the row is released right after its purchases and the run stops.
- Not everything waits for Print: shipments the ERP does not hold (not ERP-linked, printed before) print immediately on their purchase, also during a run. A row with only such shipments (`enabled` without a batch) prints right away and the run goes on to the next row.
- A Stop before a row's first label releases its empty batch at once, and the row is grey again (with a toast when a purchase failed in the browser and may still print by itself). Print and Retry read one fresh batch status first (3 s, falling back on the last one); a purchase that timed out in the browser but whose label the ERP holds counts as bought (Print prints it, Retry does not buy it again), and a purchase released as failed that prints anyway turns the row green, not red with a Retry. Skipped batch items never count as held or attached. A batch whose status has not changed for two minutes is no longer polled until its row is acted on ("check again"); Print never depends on the poll.
- Diagram status: **diagram nog bijwerken: Pick & Print**.

# P1 handoff — 2026-11-03

The authorization and coordinated reschedule changes require paired review and release across checkout, Shopify ERP, Karrio Shipping, and Karrio. The user authorized commits, pushes, and linked pull requests. No merge or deployment is authorized or performed.

- Local Frappe site, migration, and journal concurrency tests passed. Paired staging validation without real carrier purchases and required human review remain before release.
- New operation DocType and integration role require `run_migrate=true`. Configure the dedicated integration identities before rollout; drain old in-flight purchases before enabling rescheduling.
- Uncertain operations never expire. Only connector-proven pre-purchase Monta code 42 can release a dashboard attempt: its exact operation becomes `Rejected`, allowing a fresh UUID on the next click. ERP purchases rearm the same operation for bounded retries. Unknown/post-purchase outcomes and failed release callbacks retain the reservation; reconcile them instead of deleting it.
- Diagram status: **diagram nog bijwerken**. No stack diagrams were published. No ClickUp task was linked or updated.

See the checkout `docs/reschedule-coordination.md` and Karrio `docs/bamboi/ERP_AUTHORIZATION.md` for the shared contract and configuration.

## Local validation

- Karrio: 149 tests passed across ERP gates, caller authorization, Monta proof forwarding/dashboard rejection, and existing shipment behavior. This includes wrong-organization refusal before the ERP call and callback failures preserving the original carrier error.
- Monta connector: 93 tests passed, including proof excluded from mixed/transport, paid-label-call and label-download errors.
- Local MariaDB 11.8 / Frappe 16 site `p1.test`: 544 shipping tests passed (528 across 14 API/purchase/departure modules plus 16 journal/concurrency tests). The new DocType migration ran on this isolated site. No carrier or production calls were used.
