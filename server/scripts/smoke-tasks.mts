// End-to-end smoke check against the REAL Google Tasks account. Run: npm run smoke:tasks
// Creates one clearly-labelled test task, reads it back, completes it, then deletes it (always).
const { googleTasksApi: api } = await import("../src/services/tasksService.js");

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};

const title = `[SMOKE TEST] ${new Date().toISOString()}`;
let id: string | undefined;
try {
  const before = new Set((await api.listOpen(100)).map((t) => t.id));
  const created = await api.create({ title, notes: "Automated smoke test. Safe to delete.", due: "2030-01-01" });
  id = created.id;
  check("created task", Boolean(id), id);
  check("due date kept", created.due === "2030-01-01", created.due);

  const open = await api.listOpen(100);
  const fresh = open.filter((t) => !before.has(t.id));
  check("exactly one new open task, with our title", fresh.length === 1 && fresh[0].title === title, `${fresh.length} new`);

  await api.complete(id);
  check("completed task leaves the open list", !(await api.listOpen(100)).some((t) => t.id === id));
} catch (error) {
  failures++;
  console.error("FAIL  unexpected error:", error instanceof Error ? error.message : error);
} finally {
  if (id) {
    try {
      await api.remove(id);
      console.log(`CLEAN deleted test task ${id}`);
    } catch (e) {
      failures++;
      console.error(`FAIL  could not delete test task ${id}: ${e instanceof Error ? e.message : e}. Delete it manually in Google Tasks.`);
    }
  }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nTASKS SMOKE TEST PASSED");
process.exit(failures ? 1 : 0);
