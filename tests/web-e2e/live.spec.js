import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { projectA, run } from "./fixtures.js";

const liveRun = "22222222-3333-4444-5555-666666666666";

const liveDetail = {
  run: run({ runId: liveRun, status: "running", finishedAt: null, runVerdict: null, incomplete: false, confirmed: 0, rejected: 0, uncertain: 0, stoppedBecause: null, durationMs: null, lastUpdatedAt: 1 }),
  findings: { items: [], total: 0 },
  manifest: null,
  sessions: [],
  transcriptsAvailable: true,
  live: { runId: liveRun, projectId: projectA, mode: "change", base: "c".repeat(40), head: "d".repeat(40), model: null, startedAt: 1, lastEventAt: 1, sessions: [], events: [], end: null },
};

let streams;
let sseServer;
/** Frames a connection is opened with, when a test sets them; else the server's own answer. */
let opening;
let sseOrigin;

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function send(index, payload) {
  const response = streams?.filter((stream) => !stream.destroyed && !stream.writableEnded)[index ?? 0];
  if (response) response.write(frame(payload));
}

test.beforeEach(async ({ page }) => {
  streams = [];
  opening = null;
  sseServer = createServer((request, response) => {
    response.setHeader("access-control-allow-origin", "*");
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    response.flushHeaders();
    streams.push(response);
    if (opening) {
      for (const payload of opening) response.write(frame(payload));
      return;
    }
    // As pir serve answers: a stream asked to wait for a run it does not hold hears `waiting`, any other `ready`.
    const waiting = new URL(request.url, "http://fixture").searchParams.get("waitForResume") === "1";
    response.write(frame({ kind: waiting ? "waiting" : "ready", runId: liveRun }));
  });
  await new Promise((resolve) => sseServer.listen(0, "127.0.0.1", resolve));
  sseOrigin = `http://127.0.0.1:${sseServer.address().port}`;

  await page.route("**/api/overview", (route) => route.fulfill({ json: { projects: [{ projectId: projectA, name: "Fixture", remote: null, runsTotal: 1, lastRunAt: 1, lastRunStatus: "running", openFindings: 0, namedInRegistry: true }], active: [{ runId: liveRun, projectId: projectA, mode: "change", head: "d".repeat(40), model: null, startedAt: 1, sessions: 1 }] } }));
  await page.route("**/api/runs/*/*/coverage", (route) => route.fulfill({ json: { mode: "change", available: false, reason: "not-recorded" } }));
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: liveDetail });
  });
  await page.route("**/api/events?*", (route) => {
    const url = new URL(route.request().url());
    route.continue({ url: sseOrigin + url.pathname + url.search });
  });
});

test.afterEach(async () => {
  for (const stream of streams ?? []) stream.destroy();
  sseServer?.closeAllConnections();
  await new Promise((resolve) => sseServer?.close(resolve) ?? resolve());
});

test("live progress recalibrates counts, keeps connection separate from execution, and keeps the end it folds — a run that ends on the page is not waited for", async ({ page }) => {
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  await expect(page.getByRole("heading", { name: "Review in progress" })).toBeVisible();
  await expect(page.getByText("Live", { exact: true }).first()).toBeVisible();

  send(0, { kind: "progress", seq: 1, ts: Date.now(), runId: liveRun, projectId: projectA, phase: "verify", round: 1, message: "Verifying F-101", roundInfo: { round: 1, candidates: 1, fresh: 1, confirmed: 1, rejected: 0, uncertain: 1, pending: 1, summary: "Verifying" } });
  await expect(page.getByText("In progress · verify")).toBeVisible();
  await expect(page.locator(".ant-statistic").filter({ hasText: "Confirmed" }).first()).toContainText("1");
  await expect(page.getByText("Verifying F-101", { exact: true })).toBeVisible();

  send(0, { kind: "run-end", seq: 2, ts: Date.now(), runId: liveRun, projectId: projectA, status: "completed", stoppedBecause: "reviewer signaled completion", durationMs: 1000, counts: { rounds: 1, candidates: 1, confirmed: 2, rejected: 0, uncertain: 0, pending: 0 }, findings: [] });
  await expect(page.getByRole("heading", { name: "Review finished" })).toBeVisible();
  await expect(page.locator(".ant-statistic").filter({ hasText: "Confirmed" }).first()).toContainText("2");
  // The record the page reads again still says running — the row it read before the end, older than the end it folded. That is not a run executing elsewhere: the page keeps its end, and opens no stream with the wait, whose `waiting` frame would undo it.
  await page.waitForTimeout(1_200);
  await expect(page.getByRole("heading", { name: "Review finished" })).toBeVisible();
  await expect(page.locator(".ant-statistic").filter({ hasText: "Confirmed" }).first()).toContainText("2");
  expect(streams.length).toBe(1);
});

test("a failed observation stream does not mark a running review interrupted", async ({ page }) => {
  await page.unroute("**/api/events?*");
  await page.route("**/api/events?*", (route) => route.abort());
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  await expect(page.getByText("Live observation is not connected")).toBeVisible();
  await expect(page.getByText("Interrupted")).toHaveCount(0);
  await expect(page.getByText("Running", { exact: true })).toBeVisible();
  await expect(page.getByText("In progress", { exact: false }).first()).toBeVisible();
});
test("live sessions stream into the workflow timeline", async ({ page }) => {
  await page.goto(`runs/${projectA}/${liveRun}?tab=workflow`);
  await expect(page.getByText("No review sessions recorded for this run")).toBeVisible();

  send(0, { kind: "session-start", seq: 1, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "live-reviewer", sessionKind: "reviewer", role: "code reviewer", model: "zai/glm-5.3", round: 1, angle: "navigation", prompt: "Review the live diff." });
  await expect(page.locator(".wf-session")).toHaveCount(1);
  await expect(page.locator(".wf-prompt")).toContainText("Review the live diff.");

  send(0, { kind: "session-delta", seq: 2, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "live-reviewer", deltaType: "text", text: "Reading the change now." });
  await expect(page.locator(".wf-thread")).toContainText("Reading the change now.");

  send(0, { kind: "session-block", seq: 3, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "live-reviewer", block: { type: "toolCall", id: "live-call", name: "read_file", arguments: { path: "web/src/App.tsx" } } });
  send(0, { kind: "session-tool-result", seq: 4, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "live-reviewer", toolCallId: "live-call", name: "read_file", isError: false, result: "export const app = true", truncated: false });
  await expect(page.locator(".wf-tool-name")).toContainText("read_file");

  send(0, { kind: "session-end", seq: 5, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "live-reviewer", usage: { totalTokens: 100, cost: 0.01 } });
  await expect(page.locator(".wf-end")).toContainText("Session complete");
});

test("Markdown sanitizes streamed and finalized reviewer prose", async ({ page }) => {
  await page.goto(`runs/${projectA}/${liveRun}?tab=workflow`);
  await expect(page.getByText("No review sessions recorded for this run")).toBeVisible();

  const session = { runId: liveRun, projectId: projectA, sessionId: "markdown-session" };
  send(0, { ...session, kind: "session-start", seq: 1, ts: Date.now(), sessionKind: "reviewer", role: "code reviewer", model: "fixture/model", round: 1, prompt: "Review Markdown." });
  await expect(page.locator(".wf-session")).toHaveCount(1);

  const markdown = [
    "## Review heading",
    '<p onclick="void 0">Raw HTML paragraph</p>',
    "<script>void 0</script>",
    "[Unsafe destination](javascript:void(0))",
    "[Safe destination](https://example.com/review)",
  ].join("\n\n") + "\n\n";
  send(0, { ...session, kind: "session-delta", seq: 2, ts: Date.now(), deltaType: "text", text: markdown });

  const prose = page.locator(".wf-response .pir-markdown");
  const expectSanitized = async () => {
    await expect(prose.getByRole("heading", { name: "Review heading" })).toBeVisible();
    await expect(prose.getByRole("link", { name: "Safe destination" })).toHaveAttribute("href", "https://example.com/review");
    await expect(prose.getByText("Raw HTML paragraph", { exact: true })).toBeVisible();
    await expect(prose.getByText("Unsafe destination", { exact: true })).toBeVisible();
    await expect(prose.locator('script, [onclick], [href^="javascript:" i]')).toHaveCount(0);
  };
  await expectSanitized();

  send(0, { ...session, kind: "session-end", seq: 3, ts: Date.now() });
  await expect(page.locator(".wf-end")).toContainText("Session complete");
  await expectSanitized();
});

test("a live failed tool opens its error output by itself", async ({ page }) => {
  await page.goto(`runs/${projectA}/${liveRun}?tab=workflow`);
  // Wait for the observation stream to attach before publishing.
  await expect(page.getByText("No review sessions recorded for this run")).toBeVisible();
  send(0, { kind: "session-start", seq: 1, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "err-session", sessionKind: "reviewer", role: "code reviewer", model: "zai/glm-5.3", round: 1, prompt: "Review." });
  send(0, { kind: "session-block", seq: 2, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "err-session", block: { type: "toolCall", id: "err-call", name: "read_file", arguments: { path: "missing.ts" } } });
  send(0, { kind: "session-tool-result", seq: 3, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "err-session", toolCallId: "err-call", name: "read_file", isError: true, result: "read_file failed: ENOENT", truncated: false });
  const row = page.locator(".wf-tool").first();
  await expect(row).toHaveClass(/is-error/);
  await expect(row.locator(".wf-tool-body")).toContainText("ENOENT");
});

test("a refused finish_round is a failed call although isError stays false", async ({ page }) => {
  await page.goto(`runs/${projectA}/${liveRun}?tab=workflow`);
  await expect(page.getByText("No review sessions recorded for this run")).toBeVisible();

  // pir's tool boundary answers the read guard's refusal as plain text with
  // the error flag unset; the timeline must not read it as a finished round.
  send(0, { kind: "session-start", seq: 1, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "refuse-session", sessionKind: "reviewer", role: "code reviewer", model: "fixture/model", round: 2, prompt: "Coverage pass." });
  await expect(page.locator(".wf-session")).toHaveCount(1);
  send(0, { kind: "session-block", seq: 2, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "refuse-session", block: { type: "toolCall", id: "refuse-call", name: "finish_round", arguments: { summary: "Read every delivered hunk.", needsMoreRounds: false } } });
  send(0, { kind: "session-tool-result", seq: 3, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "refuse-session", toolCallId: "refuse-call", name: "finish_round", isError: false, result: "ERROR: Coverage pass incomplete: the new-side regions of delivered hunks in these files were not read at head in this session: a.ts. Read each region with read_code (revision head), then call finish_round again.", truncated: false });

  const row = page.locator(".wf-tool").first();
  await expect(row).toHaveClass(/is-error/);
  await expect(row.locator(".wf-tool-hint")).toContainText("Round not finished: Coverage pass incomplete");
  await expect(row.locator(".wf-tool-body")).toContainText("read_code (revision head)");
});

test("a live coverage pass session is labelled in the rail and the canvas", async ({ page }) => {
  await page.goto(`runs/${projectA}/${liveRun}?tab=workflow`);
  await expect(page.getByText("No review sessions recorded for this run")).toBeVisible();

  send(0, { kind: "session-start", seq: 1, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "pass-session", sessionKind: "reviewer", role: "code reviewer", model: "fixture/model", round: 2, coveragePass: true, prompt: "Coverage pass 1." });
  await expect(page.locator(".wf-session")).toHaveCount(1);
  await expect(page.locator(".wf-session-label")).toHaveText("coverage pass");
  await expect(page.locator(".wf-subline")).toContainText("coverage pass");
});

test("a live round whose slices did not complete names them", async ({ page }) => {
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  // Wait for the observation stream to attach before publishing.
  await expect(page.getByRole("heading", { name: "Review in progress" })).toBeVisible();
  await expect(page.getByText("Live", { exact: true }).first()).toBeVisible();
  send(0, { kind: "progress", seq: 1, ts: Date.now(), runId: liveRun, projectId: projectA, phase: "round-end", round: 1, message: "round 1: 2 new, 1 confirmed, 0 rejected, 0 uncertain, 1 pending", roundInfo: { round: 1, candidates: 4, fresh: 2, confirmed: 1, rejected: 0, uncertain: 0, pending: 1, slices: { total: 13, failed: [3, 7] }, summary: "slice fan-out" } });
  await expect(page.getByText("Some slices of this change were not reviewed")).toBeVisible();
  await expect(page.getByText("round 1: 2 of 13 slices did not complete (3, 7)")).toBeVisible();
});

test("an info progress line does not replace the stage headline", async ({ page }) => {
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  // Wait for the observation stream to attach before publishing.
  await expect(page.getByRole("heading", { name: "Review in progress" })).toBeVisible();
  await expect(page.getByText("Live", { exact: true }).first()).toBeVisible();
  send(0, { kind: "progress", seq: 1, ts: Date.now(), runId: liveRun, projectId: projectA, phase: "verify", round: 1, message: "Verifying F-101" });
  send(0, { kind: "progress", seq: 2, ts: Date.now(), runId: liveRun, projectId: projectA, phase: "info", message: "model request in reviewer session failed; retry 1 of 5 in 10s: rate limit" });
  await expect(page.getByRole("heading", { name: "In progress · verify" })).toBeVisible();
  // The retry line is narration: it shows in the summary and Recent activity, never the headline.
  await expect(page.getByText("retry 1 of 5 in 10s").first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "In progress · info" })).toHaveCount(0);
});

// --- ADR 0029: a page opened on a stopped run follows the segment that continues it ---

const stoppedStanding = {
  resumable: true, mode: "change", reason: null, complete: false, stoppedBecause: "max rounds reached (1)", roundsUsed: 1, tokensSpent: 5000,
  usageComplete: true, pendingCandidates: 1, looksLive: false, needsRule: false, needsBackground: false,
  limits: { maxRounds: 1, maxTokens: null, maxWallClockMs: null, maxFindings: 10, maxVerificationsPerRound: 8, verifyConcurrency: 1, minConfidence: 0 },
  suggested: { maxRounds: 2 },
};
const roundOne = { round: 1, candidates: 1, fresh: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1, summary: "round 1", reviewerRan: true };
const liveRunStart = (seq) => ({ kind: "run-start", seq, ts: Date.now(), runId: liveRun, projectId: projectA, mode: "change", base: "c".repeat(40), head: "d".repeat(40), model: "fixture/model" });
const liveRunEnd = (seq) => ({ kind: "run-end", seq, ts: Date.now(), runId: liveRun, projectId: projectA, status: "completed", stoppedBecause: "reviewer signaled completion", durationMs: 12000, counts: { rounds: 2, candidates: 1, confirmed: 1, rejected: 0, uncertain: 0, pending: 0 }, findings: [] });

/** What the server answers as the run goes: stopped, then reopened while the resumed segment runs, then complete. */
function detailFor(phase) {
  const base = {
    findings: { items: [], total: 0 }, sessions: [], transcriptsAvailable: true, manifest: { rounds: [roundOne] },
    run: run({ runId: liveRun, status: "incomplete", incomplete: true, stoppedBecause: "max rounds reached (1)", finishedAt: 9001, lastUpdatedAt: 9001, durationMs: 9000, runVerdict: null, confirmed: 0, rejected: 0, uncertain: 0 }),
    resume: stoppedStanding, live: null,
  };
  if (phase === "running") {
    return { ...base, run: { ...base.run, status: "running", finishedAt: null, durationMs: null, lastUpdatedAt: 20000 }, resume: { ...stoppedStanding, resumable: false, looksLive: true }, live: { runId: liveRun, projectId: projectA, mode: "change", base: "c".repeat(40), head: "d".repeat(40), model: null, startedAt: 1, lastEventAt: 20000, sessions: [], events: [], end: null } };
  }
  if (phase === "reopening") {
    // The dialog's `--server` command has reopened the row; the segment that continues the run has not reached this server's registry yet.
    return { ...base, run: { ...base.run, status: "running", incomplete: false, stoppedBecause: null, finishedAt: null, durationMs: null, lastUpdatedAt: 19000 }, resume: { ...stoppedStanding, stoppedBecause: null, looksLive: true } };
  }
  if (phase === "elsewhere") {
    // Continued from a terminal: the row runs again with a fresh heartbeat, and this server holds nothing of the segment — only the record tells the page.
    return { ...base, run: { ...base.run, status: "running", incomplete: false, stoppedBecause: null, finishedAt: null, durationMs: null, lastUpdatedAt: 20000 }, resume: { ...stoppedStanding, stoppedBecause: null, looksLive: true } };
  }
  if (phase === "completed") {
    return { ...base, run: { ...base.run, status: "completed", incomplete: false, stoppedBecause: "reviewer signaled completion", finishedAt: 21000, lastUpdatedAt: 21000, durationMs: 12000, runVerdict: "correct", rounds: 2, confirmed: 1 }, resume: { ...stoppedStanding, resumable: false, reason: "the run is complete — there is nothing to continue", stoppedBecause: "reviewer signaled completion", pendingCandidates: 0, suggested: {} } };
  }
  return base;
}

/** The run's REST answers follow `phase`; the event requests the page makes are collected. */
async function stoppedRunPage(page, phaseRef) {
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: detailFor(phaseRef.phase) });
  });
  const eventRequests = [];
  page.on("request", (request) => { const url = new URL(request.url()); if (url.pathname === "/api/events") eventRequests.push(url.search); });
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  await expect(page.getByText("This review stopped before completion")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Review incomplete" })).toBeVisible();
  await expect(page.getByText("Watching for a resume")).toBeVisible();
  await expect(page.getByText("This page is watching for it")).toBeVisible();
  await expect(page.getByRole("button", { name: "Resume…" })).toBeVisible();
  // A stopped run's duration is its recorded one, not a clock ticking from its start.
  await expect(page.locator(".ant-descriptions-item").filter({ hasText: "Duration" }).first()).toContainText("9.0s");
  return eventRequests;
}

/** The dialog's command runs on the server: the run reopens there, and the page follows it to its end. */
async function resumeAndFollow(page, phaseRef, firstSeq) {
  phaseRef.phase = "running";
  send(0, liveRunStart(firstSeq));
  send(0, { kind: "progress", seq: firstSeq + 1, ts: Date.now(), runId: liveRun, projectId: projectA, phase: "verify", round: 2, message: "Verifying F-102", roundInfo: { round: 2, candidates: 0, fresh: 0, confirmed: 0, rejected: 0, uncertain: 1, pending: 0, summary: "Verifying", reviewerRan: false } });
  await expect(page.getByRole("heading", { name: "In progress · verify" })).toBeVisible();
  await expect(page.getByText("Live", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Watching for a resume")).toHaveCount(0);
  await expect(page.getByText("This review stopped before completion")).toHaveCount(0);
  await expect(page.locator(".ant-statistic").filter({ hasText: "Rounds" }).first()).toContainText("2");

  phaseRef.phase = "completed";
  send(0, liveRunEnd(firstSeq + 2));
  await expect(page.getByRole("heading", { name: "Review finished" })).toBeVisible();
  await expect(page.locator(".ant-statistic").filter({ hasText: "Confirmed" }).first()).toContainText("1");
  await expect(page.locator(".ant-descriptions-item").filter({ hasText: "Duration" }).first()).toContainText("12.0s");
  // The page stays usable as the record of the whole run, and no longer waits for anything.
  await expect(page.getByText("Watching for a resume")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Resume…" })).toHaveCount(0);
}

test("a page opened on a stopped, resumable run watches for the segment that continues it, then follows it to its end", async ({ page }) => {
  const phaseRef = { phase: "stopped" };
  const eventRequests = await stoppedRunPage(page, phaseRef);
  expect(eventRequests.some((search) => search.includes(`runId=${liveRun}`) && search.includes("waitForResume=1"))).toBe(true);
  // One stream: the page reads the run's standing in the render that opens it.
  await expect.poll(() => streams.length).toBe(1);
  // The server holds no events for the run: the stream says it is waiting, and the resumed segment starts a sequence of its own.
  await expect(page.getByText("Watching for a resume")).toBeVisible();
  await resumeAndFollow(page, phaseRef, 1);
});

test("a stopped run whose ended segment is still replayed is watched the same way, and the resume lands past the replay", async ({ page }) => {
  // Inside the registry's grace the server answers the waiting request with the ended segment and `ready`, not `waiting`.
  opening = [
    liveRunStart(1),
    { kind: "progress", seq: 2, ts: 1, runId: liveRun, projectId: projectA, phase: "round-end", round: 1, message: "round 1", roundInfo: roundOne },
    { kind: "run-end", seq: 3, ts: 2, runId: liveRun, projectId: projectA, status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9000, counts: { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 }, findings: [] },
    { kind: "ready", runId: liveRun },
  ];
  const phaseRef = { phase: "stopped" };
  await stoppedRunPage(page, phaseRef);
  // A replayed start is history: the page still reads incomplete, and says it is watching, not live.
  await expect(page.getByRole("heading", { name: "Review incomplete" })).toBeVisible();
  await expect(page.getByText("Live", { exact: true })).toHaveCount(0);
  // The resumed segment's sequence continues past the replay's last seq 3.
  await resumeAndFollow(page, phaseRef, 4);
});

test("a page watching a stopped run whose stream drops before the resume began follows it all the same: the reconnection's replay of the running segment reopens the run (ADR 0029, dogfood F-324)", async ({ page }) => {
  const phaseRef = { phase: "stopped" };
  await stoppedRunPage(page, phaseRef);
  // The stream drops while the run is still stopped, and the resume begins before the page reconnects: the server then answers the waiting request with the segment that is running and `ready`, not `waiting`.
  opening = [
    liveRunStart(1),
    { kind: "progress", seq: 2, ts: Date.now(), runId: liveRun, projectId: projectA, phase: "verify", round: 2, message: "Verifying F-102", roundInfo: { round: 2, candidates: 0, fresh: 0, confirmed: 0, rejected: 0, uncertain: 1, pending: 0, summary: "Verifying", reviewerRan: false } },
    { kind: "ready", runId: liveRun },
  ];
  phaseRef.phase = "running";
  streams.filter((stream) => !stream.destroyed && !stream.writableEnded)[0].destroy();
  // Replayed for what it is — the live segment's beginning — its start reopens the run; taken for history, the page would have stayed incomplete until the run's end.
  await expect(page.getByRole("heading", { name: "In progress · verify" })).toBeVisible();
  await expect(page.getByText("Live", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Review incomplete")).toHaveCount(0);

  phaseRef.phase = "completed";
  send(0, liveRunEnd(3));
  await expect(page.getByRole("heading", { name: "Review finished" })).toBeVisible();
  await expect(page.locator(".ant-statistic").filter({ hasText: "Confirmed" }).first()).toContainText("1");
  await expect(page.getByText("Watching for a resume")).toHaveCount(0);
});

test("a page that read the reopened row before its segment reached this server goes live when the segment arrives: the record from before says nothing (dogfood F-499)", async ({ page }) => {
  const phaseRef = { phase: "stopped" };
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: detailFor(phaseRef.phase) });
  });
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  await expect(page.getByText("This page is watching for it")).toBeVisible();
  // The dialog's `--server` command reopens the row, and a read of the record lands in the moment before the segment's start reaches this server's registry: the record says running and carries no copy of the segment.
  phaseRef.phase = "reopening";
  const read = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/runs/${projectA}/${liveRun}`);
  await page.getByRole("button", { name: "Refresh run" }).click();
  await read;
  await expect(page.getByRole("heading", { name: "Review in progress" })).toBeVisible();
  await expect(page.getByText("Live unavailable")).toBeVisible();
  // The segment arrives on the page's own stream: the page is live, whatever the record from before said.
  send(0, liveRunStart(1));
  send(0, { kind: "progress", seq: 2, ts: Date.now(), runId: liveRun, projectId: projectA, phase: "verify", round: 2, message: "Verifying F-102", roundInfo: { round: 2, candidates: 0, fresh: 0, confirmed: 0, rejected: 0, uncertain: 1, pending: 0, summary: "Verifying", reviewerRan: false } });
  await expect(page.getByRole("heading", { name: "In progress · verify" })).toBeVisible();
  await expect(page.getByText("Live", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Live observation is not connected")).toHaveCount(0);
});

test("a run still executing elsewhere is not said to be watched: its stream is not asked to wait for a resume (dogfood F-330)", async ({ page }) => {
  // A run in flight writes a resumable checkpoint before its first round; one running in a terminal is not in this serve process's registry.
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: { ...liveDetail, resume: { ...stoppedStanding, looksLive: true } } });
  });
  const eventRequests = [];
  page.on("request", (request) => { const url = new URL(request.url()); if (url.pathname === "/api/events") eventRequests.push(url.search); });
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  await expect(page.getByRole("heading", { name: "Review in progress" })).toBeVisible();
  await expect(page.getByText("Live", { exact: true }).first()).toBeVisible();
  expect(eventRequests.some((search) => search.includes("waitForResume=1"))).toBe(false);
  await expect(page.getByText("Watching for a resume")).toHaveCount(0);
});

test("a page that folded a run's segment, back on a serve process that has since restarted, follows the segment that continues the run: the waiting stream starts the sequence over (ADR 0029, dogfood F-358)", async ({ page }) => {
  // The first process holds the ended segment: the page folds it, past seq 3.
  opening = [
    liveRunStart(1),
    { kind: "progress", seq: 2, ts: 1, runId: liveRun, projectId: projectA, phase: "round-end", round: 1, message: "round 1", roundInfo: roundOne },
    { kind: "run-end", seq: 3, ts: 2, runId: liveRun, projectId: projectA, status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9000, counts: { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 }, findings: [] },
    { kind: "ready", runId: liveRun },
  ];
  const phaseRef = { phase: "stopped" };
  await stoppedRunPage(page, phaseRef);
  // The stream drops and comes back to a restarted process, which holds nothing for the run: it answers `waiting`.
  opening = null;
  streams.filter((stream) => !stream.destroyed && !stream.writableEnded)[0].destroy();
  await expect.poll(() => streams.filter((stream) => !stream.destroyed && !stream.writableEnded).length).toBe(1);
  await expect.poll(() => streams.length).toBe(2);
  phaseRef.phase = "running";
  // The resumed segment starts its own sequence in the new process — seq 1 and 2, numbers the page folded before the restart.
  send(0, liveRunStart(1));
  send(0, { kind: "progress", seq: 2, ts: Date.now(), runId: liveRun, projectId: projectA, phase: "verify", round: 2, message: "Verifying F-102", roundInfo: { round: 2, candidates: 0, fresh: 0, confirmed: 0, rejected: 0, uncertain: 1, pending: 0, summary: "Verifying", reviewerRan: false } });
  await expect(page.getByRole("heading", { name: "In progress · verify" })).toBeVisible();
  phaseRef.phase = "completed";
  send(0, liveRunEnd(3));
  await expect(page.getByRole("heading", { name: "Review finished" })).toBeVisible();
});

const endedSegment = (sessionId) => [
  liveRunStart(1),
  { kind: "session-start", seq: 2, ts: 1, runId: liveRun, projectId: projectA, sessionId, sessionKind: "reviewer", role: "code reviewer", model: "fixture/model", round: 1, prompt: "The ended segment's reviewer." },
  { kind: "session-block", seq: 3, ts: 1, runId: liveRun, projectId: projectA, sessionId, block: { type: "text", text: "The ended segment's last words." } },
  { kind: "run-end", seq: 4, ts: 2, runId: liveRun, projectId: projectA, status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9000, counts: { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 }, findings: [] },
  { kind: "ready", runId: liveRun },
];

test("the timeline of a page that folded a run's segment is the resumed segment's own once the waiting stream starts the sequence over (ADR 0029, dogfood F-400)", async ({ page }) => {
  // The first process holds the ended segment, with a session the page folds — its transcript too — past seq 4.
  opening = endedSegment("old-reviewer");
  const phaseRef = { phase: "stopped" };
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: detailFor(phaseRef.phase) });
  });
  await page.goto(`runs/${projectA}/${liveRun}?tab=workflow`);
  await expect(page.locator(".wf-session")).toHaveCount(1);
  await expect(page.locator(".wf-prompt")).toContainText("The ended segment's reviewer.");
  await expect(page.locator(".wf-thread")).toContainText("The ended segment's last words.");

  // The stream drops and comes back to a restarted process, which holds nothing for the run: it answers `waiting`.
  opening = null;
  streams.filter((stream) => !stream.destroyed && !stream.writableEnded)[0].destroy();
  await expect.poll(() => streams.filter((stream) => !stream.destroyed && !stream.writableEnded).length).toBe(1);
  await expect.poll(() => streams.length).toBe(2);
  await expect(page.getByText("No review sessions recorded for this run")).toBeVisible();
  phaseRef.phase = "running";
  // The resumed segment starts its own sequence — seq 1 to 5, numbers the page folded before the restart.
  send(0, liveRunStart(1));
  send(0, { kind: "session-start", seq: 2, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "new-reviewer", sessionKind: "reviewer", role: "code reviewer", model: "fixture/model", round: 2, prompt: "The resumed segment's reviewer." });
  send(0, { kind: "session-block", seq: 3, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "new-reviewer", block: { type: "toolCall", id: "new-call", name: "read_file", arguments: { path: "web/src/App.tsx" } } });
  send(0, { kind: "session-tool-result", seq: 4, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "new-reviewer", toolCallId: "new-call", name: "read_file", isError: false, result: "export const app = true", truncated: false });
  // The rail lists the session either way — a recompute over the events. Its transcript comes from the fold, which started over with the segment.
  await expect(page.locator(".wf-prompt")).toContainText("The resumed segment's reviewer.");
  await expect(page.locator(".wf-prompt")).not.toContainText("The ended segment's reviewer.");
  await expect(page.locator(".wf-tool-name")).toContainText("read_file");
  // Past the cursor the page had before, the ended segment's session does not come back either.
  send(0, { kind: "session-end", seq: 5, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: "new-reviewer", usage: { totalTokens: 100, cost: 0.01 } });
  await expect(page.locator(".wf-end")).toContainText("Session complete");
  await expect(page.locator(".wf-session")).toHaveCount(1);
  await expect(page.locator(".wf-thread")).not.toContainText("The ended segment's last words.");
});

test("a run whose process died is watched like a stopped one, and follows the segment that resumes it (ADR 0029, dogfood F-401)", async ({ page }) => {
  const phaseRef = { phase: "stopped" };
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    // Killed mid-round: nothing finalized the row, and no run-end reached a registry. Its checkpoint says resumable; its heartbeat is stale.
    const stopped = detailFor("stopped");
    route.fulfill({ json: phaseRef.phase === "stopped"
      ? { ...stopped, run: { ...stopped.run, status: "running", incomplete: false, stoppedBecause: null, finishedAt: null, durationMs: null }, resume: { ...stoppedStanding, stoppedBecause: null } }
      : detailFor(phaseRef.phase) });
  });
  const eventRequests = [];
  page.on("request", (request) => { const url = new URL(request.url()); if (url.pathname === "/api/events") eventRequests.push(url.search); });
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  await expect(page.getByRole("heading", { name: "Review incomplete" })).toBeVisible();
  await expect(page.getByText("Review in progress")).toHaveCount(0);
  await expect(page.getByText("This review stopped before completion")).toBeVisible();
  await expect(page.getByText(/Stop reason: not recorded\. Confirmed findings remain valid/)).toBeVisible();
  await expect(page.getByText(/The process running it is gone/)).toBeVisible();
  await expect(page.getByText("Watching for a resume")).toBeVisible();
  expect(eventRequests.some((search) => search.includes(`runId=${liveRun}`) && search.includes("waitForResume=1"))).toBe(true);
  await resumeAndFollow(page, phaseRef, 1);
});

test("a page watching a run whose process died reads its record again too — read executing again in another process, then finished there, it follows the run to its end (dogfood F-459, F-490)", async ({ page }) => {
  await page.clock.install();
  const phaseRef = { phase: "stopped" };
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    // Killed mid-round, as the F-401 test's run: the row still says running, and the page reads it as one to resume and to watch.
    const stopped = detailFor("stopped");
    route.fulfill({ json: phaseRef.phase === "stopped"
      ? { ...stopped, run: { ...stopped.run, status: "running", incomplete: false, stoppedBecause: null, finishedAt: null, durationMs: null }, resume: { ...stoppedStanding, stoppedBecause: null } }
      : detailFor(phaseRef.phase) });
  });
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  await expect(page.getByRole("heading", { name: "Review incomplete" })).toBeVisible();
  await expect(page.getByText("Watching for a resume")).toBeVisible();
  // Continued from a terminal, as the dialog's "In this checkout" command does: the row runs again with a fresh heartbeat, and the page reads it as executing — nothing of that segment reaches the waiting stream.
  phaseRef.phase = "elsewhere";
  await page.clock.runFor(31_000);
  await expect(page.getByRole("heading", { name: "Review in progress" })).toBeVisible();
  await expect(page.getByText("Watching for a resume")).toHaveCount(0);
  // The watch outlives the facts that started it (dogfood F-490): the page keeps reading the record, and the run's end, reached elsewhere, reaches the page.
  phaseRef.phase = "completed";
  await page.clock.runFor(31_000);
  await expect(page.getByRole("heading", { name: "Review finished" })).toBeVisible();
  await expect(page.getByText("Watching for a resume")).toHaveCount(0);
  await expect(page.getByText("This review stopped before completion")).toHaveCount(0);
});

test("a page opened while the run executed elsewhere — answered `unavailable`, having asked to wait for nothing — watches once it reads that the run stopped: its stream is opened again for the wait (dogfood F-436, F-437)", async ({ page }) => {
  // As pir serve answers a stream that asks for no wait on a run it does not hold: `unavailable`, and the stream ends.
  await page.route("**/api/events?*", (route) => {
    if (new URL(route.request().url()).searchParams.get("waitForResume") === "1") return route.fallback();
    route.fulfill({ status: 200, contentType: "text/event-stream", body: frame({ kind: "unavailable", runId: liveRun }) });
  });
  const phaseRef = { phase: "running" };
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    // Executing in a terminal, its heartbeat fresh; then stopped, with work to continue.
    route.fulfill({ json: phaseRef.phase === "running" ? { ...liveDetail, resume: { ...stoppedStanding, looksLive: true } } : detailFor("stopped") });
  });
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  await expect(page.getByRole("heading", { name: "Review in progress" })).toBeVisible();
  await expect(page.getByText("Live unavailable")).toBeVisible();
  await expect(page.getByText("Watching for a resume")).toHaveCount(0);

  // The run stops in the terminal; the page reads its record again.
  phaseRef.phase = "stopped";
  await page.getByRole("button", { name: "Refresh run" }).click();
  await expect(page.getByRole("heading", { name: "Review incomplete" })).toBeVisible();
  await expect(page.getByText("Watching for a resume")).toBeVisible();
  await expect(page.getByText("This page is watching for it")).toBeVisible();
});

test("a page that watched a stopped run, then read it executing elsewhere and lost its stream, keeps following it: the reconnection asks to wait as well — only the record will say what becomes of the run (dogfood F-490)", async ({ page }) => {
  await page.clock.install();

  // As pir serve answers a stream that asks for no wait on a run it does not hold: `unavailable`, and the stream ends.
  await page.route("**/api/events?*", (route) => {
    if (new URL(route.request().url()).searchParams.get("waitForResume") === "1") return route.fallback();
    route.fulfill({ status: 200, contentType: "text/event-stream", body: frame({ kind: "unavailable", runId: liveRun }) });
  });
  const phaseRef = { phase: "stopped" };
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    // Stopped, with work to continue; then executing in a terminal, its heartbeat fresh — this server holds nothing of it; then stopped again.
    route.fulfill({ json: phaseRef.phase === "running" ? { ...liveDetail, live: null, resume: { ...stoppedStanding, looksLive: true } } : detailFor("stopped") });
  });
  const eventRequests = [];
  page.on("request", (request) => { const url = new URL(request.url()); if (url.pathname === "/api/events") eventRequests.push(url.search); });
  const refresh = async () => {
    const read = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/runs/${projectA}/${liveRun}`);
    await page.getByRole("button", { name: "Refresh run" }).click();
    await read;
  };
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  await expect(page.getByText("This page is watching for it")).toBeVisible();

  // The run is continued from a terminal, and the page reads it executing elsewhere: it says so. Its watch is not over — nothing of that segment reaches this server.
  phaseRef.phase = "running";
  await refresh();
  await expect(page.getByRole("heading", { name: "Review in progress" })).toBeVisible();
  await expect(page.getByText("Live unavailable")).toBeVisible();
  // The stream drops. A reconnection that asked for no wait would be answered `unavailable`, which ends it for good — and the watch with it: the page would never read that the run stopped again. It asks to wait, and is answered `waiting`.
  streams.filter((stream) => !stream.destroyed && !stream.writableEnded)[0].destroy();
  await expect.poll(() => eventRequests.filter((search) => search.includes("waitForResume=1")).length).toBe(2);
  // The waiting frame starts the page's sequence over on the record, which says the run is executing: the page says so still, and that it is not connected to it.
  await expect(page.getByRole("heading", { name: "Review in progress" })).toBeVisible();
  await expect(page.getByText("Live observation is not connected")).toBeVisible();
  await expect(page.getByText("This page is watching for it")).toHaveCount(0);

  // The run stops again: the page's own poll reads it, and it is watching already — it never asked for a stream that could not wait.
  phaseRef.phase = "stopped";
  await page.clock.runFor(31_000);
  await expect(page.getByRole("heading", { name: "Review incomplete" })).toBeVisible();
  await expect(page.getByText("This page is watching for it")).toBeVisible();
  expect(eventRequests.some((search) => !search.includes("waitForResume=1"))).toBe(false);
});

test("a page whose run was continued on its server, and stopped again with work left, asks to wait again: every turn to waiting reopens the stream, not the first alone (dogfood F-464)", async ({ page }) => {
  const phaseRef = { phase: "stopped" };
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: detailFor(phaseRef.phase) });
  });
  const eventRequests = [];
  page.on("request", (request) => { const url = new URL(request.url()); if (url.pathname === "/api/events") eventRequests.push(url.search); });
  const recordRead = () => page.waitForResponse((response) => new URL(response.url()).pathname === `/api/runs/${projectA}/${liveRun}`);
  await page.goto(`runs/${projectA}/${liveRun}?tab=overview`);
  await expect(page.getByText("This page is watching for it")).toBeVisible();
  expect(eventRequests.filter((search) => search.includes("waitForResume=1")).length).toBe(1);

  // The dialog's `--server` command continues the run here: the segment arrives on the page's own stream, and the page is live. Its record, read again at the round's end, says running — nothing to wait for now.
  phaseRef.phase = "running";
  send(0, liveRunStart(1));
  const read = recordRead();
  send(0, { kind: "progress", seq: 2, ts: Date.now(), runId: liveRun, projectId: projectA, phase: "round-end", round: 2, message: "Round 2", roundInfo: { round: 2, candidates: 0, fresh: 0, confirmed: 0, rejected: 0, uncertain: 1, pending: 0, summary: "Verifying", reviewerRan: false } });
  await expect(page.getByRole("heading", { name: "In progress · round-end" })).toBeVisible();
  await read;

  // It stops again before completion: the page asks to wait — a second time — and its stream is opened again for the wait.
  phaseRef.phase = "stopped";
  send(0, { ...liveRunEnd(3), status: "incomplete", stoppedBecause: "max rounds reached (2)", counts: { rounds: 2, candidates: 1, confirmed: 0, rejected: 0, uncertain: 1, pending: 0 } });
  await expect.poll(() => eventRequests.filter((search) => search.includes("waitForResume=1")).length).toBe(2);
  await expect(page.getByRole("heading", { name: "Review incomplete" })).toBeVisible();
  await expect(page.getByText("This page is watching for it")).toBeVisible();
});

test("a page that folded a run's segment, back on a serve process that has since restarted and already runs the segment that continues the run, follows it: a run-start newer than the folded end starts the sequence over (ADR 0029, dogfood F-466)", async ({ page }) => {
  // The first process holds the ended segment: the page folds it, past seq 3.
  opening = [
    liveRunStart(1),
    { kind: "progress", seq: 2, ts: 1, runId: liveRun, projectId: projectA, phase: "round-end", round: 1, message: "round 1", roundInfo: roundOne },
    { kind: "run-end", seq: 3, ts: 2, runId: liveRun, projectId: projectA, status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9000, counts: { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 }, findings: [] },
    { kind: "ready", runId: liveRun },
  ];
  const phaseRef = { phase: "stopped" };
  await stoppedRunPage(page, phaseRef);
  // The stream drops and comes back to a restarted process in which the resume has already begun: it holds the running segment — numbered from its own 1, having never seen the segment before — and answers with its replay and `ready`, not with `waiting`.
  opening = [
    liveRunStart(1),
    { kind: "progress", seq: 2, ts: Date.now(), runId: liveRun, projectId: projectA, phase: "verify", round: 2, message: "Verifying F-102", roundInfo: { round: 2, candidates: 0, fresh: 0, confirmed: 0, rejected: 0, uncertain: 1, pending: 0, summary: "Verifying", reviewerRan: false } },
    { kind: "ready", runId: liveRun },
  ];
  phaseRef.phase = "running";
  streams.filter((stream) => !stream.destroyed && !stream.writableEnded)[0].destroy();
  // Taken for a sequence the page had already passed, the segment would have stayed invisible: the page would have gone on showing the segment that ended.
  await expect(page.getByRole("heading", { name: "In progress · verify" })).toBeVisible();
  await expect(page.getByText("Review incomplete")).toHaveCount(0);
  phaseRef.phase = "completed";
  send(0, liveRunEnd(3));
  await expect(page.getByRole("heading", { name: "Review finished" })).toBeVisible();
});

test("a page that folded a run's segment follows the segment that continues it in the same serve process: its sessions are its own, though the sink numbers them as the segment before did (ADR 0029, dogfood F-479)", async ({ page }) => {
  // The process holds the ended segment, with a session the page folds — completed — past seq 5.
  const shared = "reviewer-1-abcdef01";
  opening = [
    liveRunStart(1),
    { kind: "session-start", seq: 2, ts: 1, runId: liveRun, projectId: projectA, sessionId: shared, sessionKind: "reviewer", role: "code reviewer", model: "fixture/model", round: 1, prompt: "The ended segment's reviewer." },
    { kind: "session-block", seq: 3, ts: 1, runId: liveRun, projectId: projectA, sessionId: shared, block: { type: "text", text: "The ended segment's last words." } },
    { kind: "session-end", seq: 4, ts: 1, runId: liveRun, projectId: projectA, sessionId: shared, usage: { totalTokens: 100, cost: 0.01 } },
    { kind: "run-end", seq: 5, ts: 2, runId: liveRun, projectId: projectA, status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9000, counts: { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 }, findings: [] },
    { kind: "ready", runId: liveRun },
  ];
  const phaseRef = { phase: "stopped" };
  await page.route("**/api/runs/*/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split("/").length > 5) return route.fallback();
    route.fulfill({ json: detailFor(phaseRef.phase) });
  });
  await page.goto(`runs/${projectA}/${liveRun}?tab=workflow`);
  await expect(page.locator(".wf-session")).toHaveCount(1);
  await expect(page.locator(".wf-prompt")).toContainText("The ended segment's reviewer.");
  await expect(page.locator(".wf-end")).toContainText("Session complete");
  // The resume runs in this process: its segment lands past the folded seq on the open stream, and its sink numbers its first reviewer as the segment before numbered its.
  phaseRef.phase = "running";
  send(0, liveRunStart(6));
  send(0, { kind: "session-start", seq: 7, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: shared, sessionKind: "reviewer", role: "code reviewer", model: "fixture/model", round: 2, prompt: "The resumed segment's reviewer." });
  send(0, { kind: "session-block", seq: 8, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: shared, block: { type: "text", text: "The resumed segment's first words." } });
  // One session, the resumed segment's own: the ended segment's — completed, with its own prompt — is neither merged into it nor left beside it.
  await expect(page.locator(".wf-session")).toHaveCount(1);
  await expect(page.locator(".wf-prompt")).toContainText("The resumed segment's reviewer.");
  await expect(page.locator(".wf-prompt")).not.toContainText("The ended segment's reviewer.");
  await expect(page.locator(".wf-thread")).toContainText("The resumed segment's first words.");
  await expect(page.locator(".wf-thread")).not.toContainText("The ended segment's last words.");
  // Running, not completed: the ended segment's end is not this session's.
  await expect(page.locator(".wf-end")).toContainText("Session running");
  send(0, { kind: "session-end", seq: 9, ts: Date.now(), runId: liveRun, projectId: projectA, sessionId: shared, usage: { totalTokens: 100, cost: 0.01 } });
  await expect(page.locator(".wf-end")).toContainText("Session complete");
});

test("a page waiting for a resume reads the run's record again while it waits — read executing again in another process, it says so and stops offering Resume…; finished there, it is not watched forever (dogfood F-361, F-499)", async ({ page }) => {
  await page.clock.install();
  const phaseRef = { phase: "stopped" };
  await stoppedRunPage(page, phaseRef);
  // The run is continued from a terminal — the dialog's "In this checkout" command. Half a minute of the page's time passes, and its poll reads the row running again, its heartbeat fresh, while this server holds nothing of the segment: the stream stays waiting.
  phaseRef.phase = "elsewhere";
  await page.clock.runFor(31_000);
  await expect(page.getByRole("heading", { name: "Review in progress" })).toBeVisible();
  await expect(page.getByText("Live unavailable")).toBeVisible();
  await expect(page.getByText("Live observation is not connected")).toBeVisible();
  // Not a run to continue — a resume would be refused as live — and not one the page is watching for.
  await expect(page.getByRole("button", { name: "Resume…" })).toHaveCount(0);
  await expect(page.getByText("This review stopped before completion")).toHaveCount(0);
  await expect(page.getByText("Watching for a resume")).toHaveCount(0);
  await expect(page.getByText("This page is watching for it")).toHaveCount(0);
  // It finishes there: nothing reaches the waiting stream; the next poll reads it.
  phaseRef.phase = "completed";
  await page.clock.runFor(31_000);
  await expect(page.getByRole("heading", { name: "Review finished" })).toBeVisible();
  await expect(page.getByText("Watching for a resume")).toHaveCount(0);
  await expect(page.getByText("This page is watching for it")).toHaveCount(0);
});

test("a page that watches a stopped run through the replay of its ended segment — the server still holds it, within its grace — reads the record again too (dogfood F-432)", async ({ page }) => {
  await page.clock.install();
  // Inside the registry's grace the server answers the waiting request with the ended segment and `ready`, not `waiting`: the stream is open, and the page is watching all the same.
  opening = [
    liveRunStart(1),
    { kind: "progress", seq: 2, ts: 1, runId: liveRun, projectId: projectA, phase: "round-end", round: 1, message: "round 1", roundInfo: roundOne },
    { kind: "run-end", seq: 3, ts: 2, runId: liveRun, projectId: projectA, status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9000, counts: { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 }, findings: [] },
    { kind: "ready", runId: liveRun },
  ];
  const phaseRef = { phase: "stopped" };
  await stoppedRunPage(page, phaseRef);
  await expect(page.getByText("Live", { exact: true })).toHaveCount(0);
  // The replay scheduled one read of the record — a `run-end` does. It fires within the first second and lands here,
  // before the run moves on: left pending, it would reload the record inside the half minute below, and the page
  // could read the end from it with the poll never run (dogfood F-449).
  await page.clock.runFor(2_000);
  await page.waitForTimeout(300);
  phaseRef.phase = "completed";
  await page.clock.runFor(31_000);
  await expect(page.getByRole("heading", { name: "Review finished" })).toBeVisible();
  await expect(page.getByText("Watching for a resume")).toHaveCount(0);
});

