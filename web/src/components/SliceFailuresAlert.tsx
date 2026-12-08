import { Alert } from "antd";
import { failedSliceRounds, sliceFailureLines } from "../lib/live-projection";
import type { RoundInfo, RunDetail } from "../lib/types";

/**
 * ADR 0027: names the slices whose review did not complete, so an incomplete
 * run says which parts of the change nobody reviewed as their own. A finished
 * run reads the manifest's `sliceFailures`; a live run reads the rounds the
 * SSE projection has seen so far, whose slice fan-outs carry their failures.
 */
export function SliceFailuresAlert({ detail, rounds }: { detail: RunDetail; rounds: RoundInfo[] }) {
  const manifest = detail.manifest;
  const failures = manifest?.sliceFailures ?? [];
  const description = failures.length > 0
    ? sliceFailureLines(failures)
    : failedSliceRounds(rounds).map(({ round, total, failed }) =>
        `round ${round}: ${failed.length} of ${total} slices did not complete (${failed.join(", ")})`);
  if (description.length === 0) return null;
  return (
    <Alert
      type="warning"
      showIcon
      style={{ marginBottom: 12 }}
      title="Some slices of this change were not reviewed"
      description={
        <ul className="pir-slice-failures">
          {description.map((line) => <li key={line}>{line}</li>)}
        </ul>
      }
    />
  );
}
