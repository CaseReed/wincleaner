/* Runs only in the dedicated native-smoke executable. The Rust host creates
 * the sandbox before this page exists and exposes no way to leave it. */
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
let operationId = 0;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function rejects(command, args, expected) {
  try {
    await invoke(command, args);
  } catch (error) {
    check(String(error).includes(expected), `${command}: unexpected refusal ${error}`);
    return;
  }
  throw new Error(`${command} accepted invalid input`);
}

async function eventually(predicate, message) {
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  check(predicate(), message);
}

async function exercise(ruleId, mode) {
  await invoke("smoke_checkpoint", { step: `${ruleId}: ${mode}` });
  const scanEvents = [];
  const cleanEvents = [];
  const unlistenScan = await listen("scan-progress", ({ payload }) => scanEvents.push(payload));
  const unlistenClean = await listen("clean-progress", ({ payload }) => cleanEvents.push(payload));
  try {
    const ruleIds = [ruleId];
    const results = await invoke("scan", { ruleIds, operationId: `smoke-${++operationId}` });
    check(results.length === 1, "scan lost the requested rule");
    const result = results[0];
    check(result.scan_id > 0 && result.path_count > 0, "scan did not measure synthetic junk");
    check(result.paths.length === 0, "scan leaked unbounded paths in its summary");
    const scanId = result.scan_id;
    const page = await invoke("scan_paths", { scanId, ruleId, offset: 0 });
    check(page.total === result.path_count && page.rows.length > 0 && page.rows.length <= 100,
      "native path paging disagrees with scan summary");
    check(page.rows[0].index === 0 && page.rows[0].bytes > 0, "path handle or size missing");
    const totals = await invoke("scan_selection", { scanId, ruleIds: [ruleId, ruleId] });
    check(totals.file_count === result.file_count && totals.total_bytes === result.total_bytes,
      "repeated selection double-counted a rule");
    await rejects("scan_paths", { scanId, ruleId, offset: page.total + 1 }, "invalid-page-offset");
    await rejects("scan_selection", { scanId, ruleIds: ["../../outside"] }, "unknown-scan-rule");

    // This test-only page is permitted to confirm synthetic cleanup itself.
    // It is neither embedded nor registered by the shipping application.
    const report = await invoke("clean", { ruleIds, mode, scanId, operationId: `smoke-${++operationId}` });
    check(report.deleted === totals.file_count && !report.cancelled, "synthetic cleanup incomplete");
    check(report.skipped.length === 0, "synthetic cleanup unexpectedly skipped files");
    if (mode === "trash") {
      check(report.freed_bytes === 0 && report.recycled_bytes === totals.total_bytes,
        "trash was credited as permanent removal");
    } else {
      check(report.recycled_bytes === 0 && report.freed_bytes === totals.total_bytes,
        "permanent removal accounting incorrect");
    }
    await rejects("scan_selection", { scanId, ruleIds }, "stale-analysis");
    await rejects("clean", { ruleIds, mode, scanId, operationId: `smoke-${++operationId}` }, "stale-analysis");
    const verdict = await invoke("sandbox_verify", { ruleIds });
    check(verdict.junk_total > 0 && verdict.junk_removed === verdict.junk_total,
      "junk remains in the synthetic profile");
    check(verdict.sentinels_intact === verdict.sentinels_total && verdict.sentinels_damaged.length === 0,
      "a protected sentinel changed");
    check(verdict.junctions_refused && verdict.outside_intact === verdict.outside_total,
      "a junction guard failed");
    await eventually(() => scanEvents.some((event) => event.total > 0 && event.done === event.total),
      "scan progress never crossed real WebView IPC");
    await eventually(() => cleanEvents.some((event) => event.done_rules === event.total_rules),
      "clean progress never crossed real WebView IPC");
    check(cleanEvents.every((event) => event.done_rules <= event.total_rules), "progress exceeded total");
  } finally {
    unlistenScan();
    unlistenClean();
  }
}

(async () => {
  await invoke("smoke_checkpoint", { step: "frontend loaded" });
  const rules = await invoke("list_rules");
  check(rules.some((rule) => rule.id === "windows.temp"), "sandbox catalogue missing temp rule");
  await exercise("windows.temp", "trash");
  await exercise("windows.thumbnails", "permanent");
  document.getElementById("status").textContent = "Native IPC smoke passed.";
  await invoke("smoke_finish", { error: null });
})().catch(async (error) => {
  document.getElementById("status").textContent = String(error);
  await invoke("smoke_finish", { error: String(error) });
});
