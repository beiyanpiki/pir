import { test, expect } from "@playwright/test";
import { detail, finding, findingDetail, projectA, run, runA, runB, transcript } from "./fixtures.js";

const auditCoverage = {
  mode: "audit",
  available: true,
  summary: {
    filesTotal: 4, filesNotSelected: 1, filesExcluded: 0, filesInScope: 3,
    filesReviewed: 2, filesPartial: 1, filesUnreviewed: 0, filesBlocked: 0, filesFailed: 0,
    batchesTotal: 4, batchesCompleted: 3, batchesBlocked: 1, batchesFailed: 0,
  },
  units: [{ id: "unit-1", module: "web", state: "reviewed", files: 2, attempts: 1 }],
  files: [{ path: "web/src/x.ts", blobId: "b", state: "reviewed", rangesTotal: 4, rangesReviewed: 4 }],
  target: {},
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/overview", (route) => route.fulfill({ json: { projects: [{ projectId: projectA, name: "Fixture", remote: null, runsTotal: 2, lastRunAt: 1, lastRunStatus: "completed", openFindings: 1, namedInRegistry: true }], active: [] } }));
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: detail(url.pathname.split("/")[4]) });
  });
  await page.route("**/api/runs/*/*/coverage", (route) => route.fulfill({ json: auditCoverage }));
  await page.route("**/api/runs/*/*/transcript/*", (route) => {
    const parts = new URL(route.request().url()).pathname.split("/");
    const id = parts[4];
    route.fulfill({ json: transcript(id === runA ? "RUN A" : "RUN B") });
  });
  await page.route("**/api/runs/*/*/findings/*", (route) => route.fulfill({ json: findingDetail() }));
  // As pir serve answers a stream on a run it does not hold: `waiting` when asked to wait, `unavailable` when not
  // (live.spec.js's mock). A resumable run's page opens one; unrouted, it went through the dev proxy to a port
  // nothing listens on (dogfood F-403).
  await page.route("**/api/events?*", (route) => {
    const url = new URL(route.request().url());
    const waiting = url.searchParams.get("waitForResume") === "1";
    route.fulfill({ status: 200, contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: waiting ? "waiting" : "unavailable", runId: url.searchParams.get("runId") })}\n\n` });
  });
});

test("the same session file under a different run never reuses the previous transcript", async ({ page }) => {
  await page.goto(`runs/${projectA}/${runA}?tab=workflow`);
  await expect(page.locator(".wf-thread")).toContainText("SESSION BODY RUN A");
  await expect(page.locator(".wf-tool")).toHaveCount(1);
  await expect(page.locator(".wf-tool-name")).toContainText("read_file");
  await expect(page.locator(".wf-tools-title")).toHaveCount(0);

  await page.evaluate((url) => { history.pushState({}, "", url); dispatchEvent(new PopStateEvent("popstate")); }, `/runs/${projectA}/${runB}?tab=workflow`);
  await expect(page.locator(".wf-thread")).toContainText("SESSION BODY RUN B");
  await expect(page.locator(".wf-thread")).not.toContainText("SESSION BODY RUN A");
});

test("the workflow timeline lists tool rows directly and expands reasoning", async ({ page }) => {
  await page.goto(`runs/${projectA}/${runA}?tab=workflow`);
  await expect(page.locator(".wf-thread")).toContainText("SESSION BODY RUN A");
  await expect(page.locator(".wf-reasoning")).toContainText("Reasoning");
  // Reasoning is expanded on arrival, not hidden behind a click.
  await expect(page.locator(".wf-reasoning").first()).toHaveAttribute("open", "");
  // Tool rows are listed directly: the call is visible without opening a group,
  // and its body is mounted only once the row is opened.
  const tool = page.locator(".wf-tool").first();
  await expect(tool.locator(".wf-tool-body")).toHaveCount(0);
  await tool.locator(".wf-tool-summary").click();
  await expect(tool.locator(".wf-tool-body")).toHaveCount(1);
  await expect(tool.locator(".wf-tool-name")).toHaveText("read_file");
  await expect(tool.locator(".wf-tool-hint")).toContainText("session.ts");

  const before = await page.evaluate(() => history.length);
  await page.getByLabel("Search sessions").fill("nav");
  await expect.poll(() => page.evaluate(() => new URL(window.location.href).searchParams.get("q"))).toBe("nav");
  await page.waitForTimeout(400);
  expect(await page.evaluate(() => history.length)).toBe(before);
});

test("the finding drawer closes with Escape and returns focus to its trigger", async ({ page }) => {
  await page.goto(`runs/${projectA}/${runA}?tab=findings`);
  await expect(page.getByText("Reported (1)")).toBeVisible();
  const row = page.locator(".pir-finding-row").first();
  await expect(row).toContainText("Switch reuses the previous transcript");
  await row.click();
  await expect(page.getByText("Verifier rationale")).toBeVisible();
  await expect(page.locator(".ant-drawer")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".ant-drawer-open")).toHaveCount(0);
  await expect(row).toBeFocused();
});

test("audit coverage reads the batch fields the engine actually persists", async ({ page }) => {
  await page.goto(`runs/${projectA}/${runA}?tab=coverage`);
  await expect(page.getByText("3 / 4")).toBeVisible();
  await expect(page.getByText("Blocked / failed")).toBeVisible();
  await expect(page.getByText("Reviewed", { exact: true })).toBeVisible();
});
test("the session rail switches the timeline to the verifier", async ({ page }) => {
  await page.goto(`runs/${projectA}/${runA}?tab=workflow`);
  await expect(page.locator(".wf-session")).toHaveCount(2);
  await page.locator(".wf-session").filter({ hasText: "F-101" }).click();
  await expect(page.locator(".wf-title")).toHaveText("F-101");
  await expect(page.locator(".wf-meta")).toContainText("verifier-r1-F-101.json");
  await expect(page).toHaveURL(/session=/);
});
test("a long transcript mounts in slices and defers offscreen markdown", async ({ page }) => {
  const bulk = "The reviewer read the workspace and compared the change against the recorded baseline. ".repeat(60);
  const messages = [{ role: "user", content: "Review this change.", timestamp: 1 }];
  for (let i = 0; i < 40; i++) {
    messages.push({ role: "assistant", content: [{ type: "text", text: `Paragraph ${i}. ${bulk}` }], model: "fixture/model", timestamp: i + 2 });
  }
  // Sample the mounted thread from the first frame so the growth is observable
  // even though the slices finish within a second.
  await page.addInitScript(() => {
    window.__counts = [];
    const sample = () => {
      window.__counts.push(document.querySelectorAll(".wf-response").length);
      if (window.__counts.length < 600) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.route("**/api/runs/**/transcript/**", (route) =>
    route.fulfill({ json: { prompt: "Review this change.", messages, model: "fixture/model", startedAt: "2026-10-28T00:00:00Z", endedAt: "2026-10-28T00:05:00Z" } }),
  );
  await page.goto(`runs/${projectA}/${runA}?tab=workflow`);
  await expect(page.locator(".wf-response").first()).toBeVisible();
  // Prose outside the viewport is not parsed, and the thread mounts in slices:
  // only a handful of the 40 blocks are real markdown at any moment.
  const mounted = await page.locator(".pir-markdown:not(.is-deferred)").count();
  const deferred = await page.locator(".pir-markdown.is-deferred").count();
  expect(mounted).toBeGreaterThan(0);
  expect(mounted).toBeLessThan(12);
  expect(deferred).toBeGreaterThan(3);
  // The deferred prose is still real text: find-in-page and assistive tech can
  // read it before the markdown is parsed.
  await expect(page.locator(".wf-plain-text").first()).toContainText("Paragraph");
  // Slicing is observable: the thread grows from a first screenful to the whole.
  await expect.poll(() => page.locator(".wf-response").count()).toBe(40);
  const counts = await page.evaluate(() => window.__counts);
  const smallest = Math.min(...counts.filter((value) => value > 0));
  expect(smallest).toBeLessThan(40);
  expect(Math.max(...counts)).toBe(40);
});
test("a refused terminal call in a persisted transcript renders as failed", async ({ page }) => {
  const messages = [
    { role: "user", content: "Coverage pass.", timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", id: "call-refuse", name: "finish_round", arguments: { summary: "Read every delivered hunk." } }], model: "fixture/model", timestamp: 2 },
    { role: "toolResult", toolCallId: "call-refuse", toolName: "finish_round", isError: false, content: [{ type: "text", text: "ERROR: Slice 2 incomplete: the new-side regions of delivered hunks in these files were not read at head in this session: a.ts. Read each region with read_code (revision head), then call finish_round again." }], timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "Reading the delivered regions now." }], model: "fixture/model", timestamp: 4 },
  ];
  await page.route("**/api/runs/**/transcript/**", (route) =>
    route.fulfill({ json: { prompt: "Coverage pass.", messages, model: "fixture/model", startedAt: "2026-10-28T00:00:00Z", endedAt: "2026-10-28T00:05:00Z" } }),
  );
  await page.goto(`runs/${projectA}/${runA}?tab=workflow`);
  const row = page.locator(".wf-tool").first();
  await expect(row).toHaveClass(/is-error/);
  await expect(row.locator(".wf-tool-hint")).toContainText("Round not finished: Slice 2 incomplete");
  await expect(row.locator(".wf-tool-body")).toContainText("Tool call failed");
});


test("a persisted coverage pass session is labelled in the rail", async ({ page }) => {
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: detail(runA, { sessions: [
      { file: "reviewer-r1.json", sessionKind: "reviewer", round: 1 },
      { file: "reviewer-r2-coverage.json", sessionKind: "reviewer", round: 2, coveragePass: true },
      { file: "verifier-r2-F-101.json", sessionKind: "verifier", round: 2, displayId: "F-101" },
    ] }) });
  });
  await page.goto(`runs/${projectA}/${runA}?tab=workflow`);
  await expect(page.locator(".wf-session")).toHaveCount(3);
  await expect(page.locator(".wf-session").filter({ hasText: "coverage pass" })).toBeVisible();
  await page.locator(".wf-session").filter({ hasText: "coverage pass" }).click();
  await expect(page.locator(".wf-title")).toHaveText("coverage pass");
});

test("a manifest's slice failures are named one line each and the rounds table names the fan-out", async ({ page }) => {
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: detail(runA, {
      manifest: {
        schemaVersion: 1, runId: runA, projectId: projectA, mode: "change", status: "incomplete",
        base: "c".repeat(40), head: "d".repeat(40), model: "fixture/model", startedAt: 1, finishedAt: 2,
        stoppedBecause: "reviewer signaled completion", incomplete: true, maxFindings: null,
        rounds: [{ round: 1, candidates: 4, fresh: 2, confirmed: 1, rejected: 0, uncertain: 0, slices: { total: 13, failed: [2, 5] }, summary: "slice fan-out" }],
        plugins: [], sessions: [], durationMs: 1, estimatedTokens: 0,
        sliceFailures: [
          { slice: 2, files: ["src/f02.ts", "src/f03.ts"], error: "reviewer did not call finish_round; round incomplete", unreadHunks: 0 },
          { slice: 5, files: ["src/f08.ts"], error: "not started: token budget exhausted (max tokens)", unreadHunks: 3 },
        ],
      },
    }) });
  });
  await page.goto(`runs/${projectA}/${runA}?tab=overview`);
  await expect(page.getByText("Some slices of this change were not reviewed")).toBeVisible();
  await expect(page.getByText("slice 2 not reviewed (src/f02.ts, src/f03.ts): reviewer did not call finish_round; round incomplete — its diff reached coverage passes or other sessions' reads only; no session reviewed it as its own")).toBeVisible();
  await expect(page.getByText(/3 hunk\(s\) of its diff reached no session/)).toBeVisible();

  await page.getByRole("tab", { name: "Details" }).click();
  const roundsCard = page.locator(".ant-card").filter({ hasText: "Rounds" });
  await expect(roundsCard.locator(".ant-table-row").first()).toContainText("13 slices · 2 not reviewed");
});

const resumeStanding = {
  resumable: true, mode: "change", reason: null, complete: false, stoppedBecause: "max rounds reached (12)", roundsUsed: 12, tokensSpent: 85_000_000,
  usageComplete: true, pendingCandidates: 4,
  limits: { maxRounds: 12, maxTokens: null, maxWallClockMs: null, maxFindings: 10, maxVerificationsPerRound: 8, verifyConcurrency: 1, minConfidence: 0 },
  suggested: { maxRounds: 18 }, looksLive: false,
};

async function stoppedRun(page, resume, runOverrides = {}) {
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: detail(url.pathname.split("/")[4], {
      run: run({ runId: runA, status: "incomplete", incomplete: true, stoppedBecause: "max rounds reached (12)", finishedAt: 3, lastUpdatedAt: 3, ...runOverrides }),
      resume,
    }) });
  });
  await page.goto(`runs/${projectA}/${runA}`);
}

test("a stopped run's alert offers Resume… and the dialog builds the command from the checkpoint's standing", async ({ page }) => {
  await stoppedRun(page, resumeStanding);
  await expect(page.getByText("This review stopped before completion")).toBeVisible();
  await expect(page.getByText(/Stop reason: max rounds reached \(12\)\. Confirmed findings remain valid/)).toBeVisible();
  await page.getByRole("button", { name: "Resume…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  // The dialog opens on the limit that stopped the run, raised; every other field is the run's own and adds no flag.
  await expect(dialog.getByLabel("Max rounds")).toHaveValue("18");
  await expect(dialog.getByLabel("Max tokens")).toHaveValue("unlimited");
  await expect(dialog.getByText(`pir find --resume ${runA} --max-rounds 18`, { exact: true })).toBeVisible();
  await expect(dialog.getByText(`pir find --resume ${runA} --max-rounds 18 --server http://127.0.0.1:${process.env.PIR_WEB_E2E_PORT}`, { exact: true })).toBeVisible();
  await dialog.getByLabel("Max tokens").fill("150000000");
  await expect(dialog.getByText(`pir find --resume ${runA} --max-rounds 18 --max-tokens 150000000`, { exact: true })).toBeVisible();
  // A limit the preflight would refuse is an error, and no command is offered.
  await dialog.getByLabel("Max rounds").fill("12");
  await expect(dialog.getByText(/max rounds must be above the 12 already run/)).toBeVisible();
  await expect(dialog.getByText("In this checkout")).toHaveCount(0);
});

test("a stopped run with nothing to continue says why and offers no Resume… action", async ({ page }) => {
  await stoppedRun(page, {
    ...resumeStanding, resumable: false, mode: "change", stoppedBecause: "reviewer signaled completion", pendingCandidates: 0, suggested: {},
    reason: "its reviewer signaled completion; what it left unfinished is not work a resume picks up",
  });
  await expect(page.getByText("This review stopped before completion")).toBeVisible();
  await expect(page.getByText("This run cannot be resumed: its reviewer signaled completion; what it left unfinished is not work a resume picks up.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Resume…" })).toHaveCount(0);
});

test("the Resume… dialog is open for the run it was opened on: a page that moves to another run carries no dialog over (dogfood F-404)", async ({ page }) => {
  await stoppedRun(page, resumeStanding);
  // The other run can be continued too — stopped at another point — and its record answers for itself.
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    const id = url.pathname.split("/")[4];
    const standing = id === runA ? resumeStanding : { ...resumeStanding, stoppedBecause: "max rounds reached (9)", roundsUsed: 9, limits: { ...resumeStanding.limits, maxRounds: 9 }, suggested: { maxRounds: 14 } };
    route.fulfill({ json: detail(id, { run: run({ runId: id, status: "incomplete", incomplete: true, stoppedBecause: standing.stoppedBecause, finishedAt: 3, lastUpdatedAt: 3 }), resume: standing }) });
  });
  await page.getByRole("button", { name: "Resume…" }).click();
  await expect(page.getByRole("dialog").getByText(`pir find --resume ${runA} --max-rounds 18`, { exact: true })).toBeVisible();

  // The route's other params, under the one page instance.
  const moveTo = async (run) => {
    await page.evaluate((url) => { history.pushState({}, "", url); dispatchEvent(new PopStateEvent("popstate")); }, `/runs/${projectA}/${run}`);
  };
  await moveTo(runB);
  await expect(page.getByText(/Stop reason: max rounds reached \(9\)\. Confirmed findings remain valid/)).toBeVisible();
  // No dialog for a run the user did not ask to resume.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Back on the first run, its dialog is not open either: leaving the run closed it, and returning is not asking again (dogfood F-474).
  await moveTo(runA);
  await expect(page.getByText(/Stop reason: max rounds reached \(12\)\. Confirmed findings remain valid/)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // The other run's own action opens one for it.
  await moveTo(runB);
  await expect(page.getByText(/Stop reason: max rounds reached \(9\)\. Confirmed findings remain valid/)).toBeVisible();
  await page.getByRole("button", { name: "Resume…" }).click();
  await expect(page.getByRole("dialog").getByText(new RegExp(`^pir find --resume ${runB} --max-rounds \\d+$`))).toBeVisible();
});

test("a run that started with a user background asks for it again before any command is offered", async ({ page }) => {
  await stoppedRun(page, { ...resumeStanding, needsBackground: true });
  await page.getByRole("button", { name: "Resume…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Give again what a resume cannot inherit")).toBeVisible();
  await expect(dialog.getByText(/this run started with a user background/)).toBeVisible();
  await expect(dialog.getByText("In this checkout")).toHaveCount(0);
  await dialog.getByLabel("Background text").fill("This change is one step of the billing rollout.");
  await expect(dialog.getByText(`pir find --resume ${runA} --max-rounds 18 --background 'This change is one step of the billing rollout.'`, { exact: true })).toBeVisible();
});

test("a complete run with diff left unread offers Resume… from an info alert, on the ceiling that refused the coverage pass", async ({ page }) => {
  // The run stands complete and its findings stand; a ceiling kept the coverage pass from the diff no session read, and the checkpoint says resumable (ADR 0029, dogfood F-299).
  const unread = { mode: "change", available: true, summary: { hunksTotal: 5, hunksCovered: 4, filesTotal: 2, filesCovered: 2, files: [{ path: "web/src/x.ts", covered: 4, total: 5 }] }, files: [{ path: "web/src/x.ts", covered: 4, total: 5 }] };
  await page.route("**/api/runs/*/*/coverage", (route) => route.fulfill({ json: unread }));
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: detail(url.pathname.split("/")[4], {
      run: run({ runId: runA, status: "completed", incomplete: false, stoppedBecause: "reviewer signaled completion", finishedAt: 3, lastUpdatedAt: 3, durationMs: 9000 }),
      resume: {
        ...resumeStanding, complete: true, stoppedBecause: "reviewer signaled completion", roundsUsed: 2, tokensSpent: 85_000_000, pendingCandidates: 0,
        limits: { maxRounds: 2, maxTokens: 85_000_000, maxWallClockMs: null, maxFindings: 10, maxVerificationsPerRound: 8, verifyConcurrency: 1, minConfidence: 0 },
        suggested: { maxTokens: 127_500_000 },
      },
    }) });
  });
  await page.goto(`runs/${projectA}/${runA}`);
  await expect(page.getByText("Diff of this change reached no session")).toBeVisible();
  await expect(page.getByText(/The review is complete and its findings stand, but a ceiling refused the coverage pass for 1 of 5 diff hunks\. A resume reads the rest under the run's own id\./)).toBeVisible();
  await expect(page.getByText("This review stopped before completion")).toHaveCount(0);
  // Complete, so the run is not executing: nothing reads as a live review (the watch itself is live.spec.js's).
  await expect(page.getByText("Live", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Resume…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(`pir find --resume ${runA} --max-tokens 127500000`, { exact: true })).toBeVisible();
  await expect(dialog.getByText(/This run is complete, with diff no session read: a ceiling refused its coverage pass\. Its findings stand; the resume reads the rest\./)).toBeVisible();
});

test("a failed run that left work is offered Resume… from the stop alert, never as a complete run whose coverage pass a ceiling refused (dogfood F-327)", async ({ page }) => {
  // Failed in a terminal without transcripts: no manifest says `incomplete`, so the row's status is all the page has — and a failed row reads as not incomplete.
  await stoppedRun(page, { ...resumeStanding, stoppedBecause: "session crashed in verification" }, { status: "failed", incomplete: false, stoppedBecause: "session crashed in verification" });
  await expect(page.getByRole("heading", { name: "Review failed" })).toBeVisible();
  await expect(page.getByText("This review stopped before completion")).toBeVisible();
  await expect(page.getByText(/Stop reason: session crashed in verification\. Confirmed findings remain valid/)).toBeVisible();
  await expect(page.getByText("Diff of this change reached no session")).toHaveCount(0);
  await expect(page.getByText(/a ceiling refused the coverage pass/)).toHaveCount(0);
  await page.getByRole("button", { name: "Resume…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/This run stopped before completion: session crashed in verification\. It carries over/)).toBeVisible();
  await expect(dialog.getByText(/This run is complete, with diff no session read/)).toHaveCount(0);
  await expect(dialog.getByText(`pir find --resume ${runA} --max-rounds 18`, { exact: true })).toBeVisible();
});

test("a run whose process died is offered Resume…: its row still says running, but its heartbeat is stale and nothing is executing it (ADR 0029, dogfood F-401)", async ({ page }) => {
  // Killed mid-round: nothing finalized the row and the checkpoint stays resumable. This serve process holds nothing of the run — asked to wait, its stream says so.
  await page.route("**/api/events?*", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "waiting", runId: runA })}\n\n` }));
  await stoppedRun(page, { ...resumeStanding, stoppedBecause: null }, { status: "running", incomplete: false, stoppedBecause: null, finishedAt: null, durationMs: null });
  await expect(page.getByRole("heading", { name: "Review incomplete" })).toBeVisible();
  await expect(page.getByText("Review in progress")).toHaveCount(0);
  await expect(page.getByText("Live observation is not connected")).toHaveCount(0);
  await expect(page.getByText("This review stopped before completion")).toBeVisible();
  await expect(page.getByText(/Stop reason: not recorded\. Confirmed findings remain valid/)).toBeVisible();
  await expect(page.getByText(/The process running it is gone/)).toBeVisible();
  // Nothing wrote the run down, so its record says running and not incomplete: the overview's outcome and the details' completeness read the run as the page does — not finished, not complete (dogfood F-454).
  await expect(page.getByText("Incomplete review")).toBeVisible();
  await expect(page.getByText("Execution finished")).toHaveCount(0);
  await page.getByRole("tab", { name: "Details" }).click();
  await expect(page.locator(".ant-descriptions-item").filter({ hasText: "Completeness" })).toContainText("Incomplete");
  await expect(page.locator(".ant-descriptions-item").filter({ hasText: "Execution" }).first()).toContainText("Incomplete");
  await page.getByRole("tab", { name: "Overview" }).click();
  // (That the page watches for the resume is live.spec.js's, with a stream that stays open.)
  await page.getByRole("button", { name: "Resume…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/This run stopped before completion \(its process died without a verdict\)\. It carries over/)).toBeVisible();
  // A stale heartbeat is no obstacle to the command: nothing asks for --resume-force.
  await expect(dialog.getByText("--resume-force")).toHaveCount(0);
  await expect(dialog.getByText(`pir find --resume ${runA} --max-rounds 18`, { exact: true })).toBeVisible();
});

test("the dialog opens on the standing the run stopped with last: stopped again after a resumed segment, its draft is the new stop's (dogfood F-329)", async ({ page }) => {
  // The page's first read of the run is the first stop; the stream's `unavailable` calibrates it from REST once, and that read is the second stop's.
  let reads = 0;
  const stoppedAgain = { ...resumeStanding, stoppedBecause: "max rounds reached (18)", roundsUsed: 18, tokensSpent: 120_000_000, limits: { ...resumeStanding.limits, maxRounds: 18 }, suggested: { maxRounds: 27 } };
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    reads += 1;
    const standing = reads === 1 ? resumeStanding : stoppedAgain;
    route.fulfill({ json: detail(url.pathname.split("/")[4], {
      run: run({ runId: runA, status: "incomplete", incomplete: true, stoppedBecause: standing.stoppedBecause, finishedAt: 3, lastUpdatedAt: 3 }),
      resume: standing,
    }) });
  });
  await page.route("**/api/events?*", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "unavailable", runId: runA })}\n\n` }));
  await page.goto(`runs/${projectA}/${runA}`);
  await expect(page.getByText(/Stop reason: max rounds reached \(18\)\. Confirmed findings remain valid/)).toBeVisible();
  await page.getByRole("button", { name: "Resume…" }).click();
  const dialog = page.getByRole("dialog");
  // A draft left from the stop before would offer 18 rounds — refused for the 18 already run — and no command.
  await expect(dialog.getByLabel("Max rounds")).toHaveValue("27");
  await expect(dialog.getByText(`pir find --resume ${runA} --max-rounds 27`, { exact: true })).toBeVisible();
  await expect(dialog.getByText("Fix the fields to build the command")).toHaveCount(0);
});

test("a stopped audit's Resume… dialog builds `pir audit --resume`, with no rounds to raise", async ({ page }) => {
  await stoppedRun(page, {
    ...resumeStanding, mode: "audit", stoppedBecause: "token budget exhausted (85000000 tokens)", roundsUsed: 3, pendingCandidates: 0,
    limits: { ...resumeStanding.limits, maxRounds: null, maxTokens: 100_000_000 }, suggested: { maxTokens: 150_000_000 },
  }, { mode: "audit", base: null, stoppedBecause: "token budget exhausted (85000000 tokens)" });
  await expect(page.getByText("This review stopped before completion")).toBeVisible();
  await page.getByRole("button", { name: "Resume…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  // `audit --max-rounds` is refused by the CLI, so the audit's dialog has no rounds field; the token ceiling opens raised.
  await expect(dialog.getByLabel("Max rounds")).toHaveCount(0);
  await expect(dialog.getByLabel("Max tokens")).toHaveValue("150000000");
  await expect(dialog.getByText(`pir audit --resume ${runA} --max-tokens 150000000`, { exact: true })).toBeVisible();
  await expect(dialog.getByText(`pir find --resume`, { exact: false })).toHaveCount(0);
});
