import { useState } from "react";
import { Alert, Button, Input, Modal, Space, Switch, Typography } from "antd";
import { CopyButton } from "./CopyButton";
import { fmtCount } from "../lib/format";
import { initialResumeDraft, remoteResumeCommand, resumeCommandFor, resumeFlags, type ResumeDraft } from "../lib/resume-command";
import type { RunResumeView } from "../lib/types";

function CommandLine({ command }: { command: string }) {
  return (
    <div style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: 4 }}>
      <Typography.Text code style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", flex: 1 }}>{command}</Typography.Text>
      <CopyButton size="small" text={command} label="Copy" />
    </div>
  );
}

function LimitField({ label, hint, value, onChange, width = 176, multiline = false }: { label: string; hint: string; value: string; onChange: (value: string) => void; width?: number; multiline?: boolean }) {
  // A fixed-width column, so the fields sit side by side and a long hint wraps under its own input.
  const input = multiline
    ? <Input.TextArea aria-label={label} title={hint} value={value} onChange={(event) => onChange(event.target.value)} autoSize={{ minRows: 1, maxRows: 6 }} />
    : <Input aria-label={label} title={hint} value={value} onChange={(event) => onChange(event.target.value)} />;
  return (
    <label style={{ display: "inline-flex", flexDirection: "column", gap: 2, width }}>
      <span className="pir-muted">{label}</span>
      {input}
      <span className="pir-muted" style={{ fontSize: 12 }}>{hint}</span>
    </label>
  );
}

/**
 * The resume command generator (ADR 0029). The web tier is read-only — it
 * never starts a review — so its whole part in a resume is this: say what
 * the run's checkpoint says about continuing it, build the `pir find
 * --resume` command — `pir audit --resume` for an audit — prefilled with the
 * limits that get the run past what stopped it, and with a rule file or a
 * user background the run started with, which a resume cannot inherit, and
 * copy it for a terminal — for this checkout or for this server.
 */
/** `complete`: the run stands complete with diff left unread — a ceiling refused its coverage pass — and the resume reads the rest. */
export function ResumeDialog({ open, onClose, runId, resume, complete = false }: { open: boolean; onClose: () => void; runId: string; resume: RunResumeView; complete?: boolean }) {
  const [draft, setDraft] = useState<ResumeDraft>(() => initialResumeDraft(resume));
  const { flags, errors } = resumeFlags(resume, draft);
  const local = resumeCommandFor(resume.mode, runId, flags);
  const remote = remoteResumeCommand(local, window.location.origin, flags);
  const update = (patch: Partial<ResumeDraft>): void => setDraft((previous) => ({ ...previous, ...patch }));

  return (
    <Modal
      open={open}
      onCancel={onClose}
      title={`Resume run ${runId.slice(0, 8)}`}
      width={640}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <Space orientation="vertical" size={12} style={{ width: "100%" }}>
        <Typography.Paragraph style={{ marginBottom: 0 }}>
          {complete
            ? "This run is complete, with diff no session read: a ceiling refused its coverage pass. Its findings stand; the resume reads the rest. It carries over "
            : `This run stopped before completion${resume.stoppedBecause ? `: ${resume.stoppedBecause}` : " (its process died without a verdict)"}. It carries over `}
          {resume.roundsUsed} round{resume.roundsUsed === 1 ? "" : "s"}, {resume.usageComplete ? "" : "about "}
          {fmtCount(resume.tokensSpent)} tokens and {resume.pendingCandidates} pending candidate{resume.pendingCandidates === 1 ? "" : "s"}. The web UI never
          starts a review: copy a command and run it in a terminal.
        </Typography.Paragraph>
        <div>
          <Typography.Text strong>Raise a limit</Typography.Text>
          <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
            {resume.mode === "audit" ? "Tokens" : "Rounds and tokens"} already spent count against the limit, so the resume needs the limit that stopped the run raised
            above what it used. Every other limit is inherited; a field left at the run's own value adds no flag.
          </Typography.Paragraph>
          <Space wrap size={16} align="start">
            {resume.mode !== "audit" && (
              <LimitField label="Max rounds" hint="whole number above the rounds already run" value={draft.maxRounds} onChange={(value) => update({ maxRounds: value })} />
            )}
            <LimitField label="Max tokens" hint="whole number above the tokens spent, or unlimited" value={draft.maxTokens} onChange={(value) => update({ maxTokens: value })} />
            <LimitField label="Max findings" hint="whole number, or unlimited" value={draft.maxFindings} onChange={(value) => update({ maxFindings: value })} />
          </Space>
        </div>
        {(resume.needsRule || resume.needsBackground) && (
          <div>
            <Typography.Text strong>Give again what a resume cannot inherit</Typography.Text>
            <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
              The checkpoint keeps the rule file and the user background this run started with only as hashes, so the command has to carry the same{" "}
              <code>--rule</code> and <code>--background</code> again — another one is refused.
            </Typography.Paragraph>
            <Space wrap size={16} align="start">
              {resume.needsRule && (
                <LimitField label="Rule file" hint="the run's own --rule path" value={draft.rule} onChange={(value) => update({ rule: value })} width={240} />
              )}
              {resume.needsBackground && (
                <LimitField label="Background file" hint="the run's own --background-file path, or leave empty and give the text" value={draft.backgroundFile} onChange={(value) => update({ backgroundFile: value })} width={240} />
              )}
              {resume.needsBackground && (
                <LimitField label="Background text" hint="the run's own --background text, when it gave no file" value={draft.background} onChange={(value) => update({ background: value })} width={240} multiline />
              )}
            </Space>
          </div>
        )}
        {resume.looksLive && (
          <div>
            <Space size={8} align="start">
              <Switch checked={draft.force} onChange={(checked) => update({ force: checked })} aria-label="Add --resume-force" />
              <span>
                Add <code>--resume-force</code> — this run's heartbeat is under ten minutes old, so a resume refuses it while its process may still be
                running. Turn this on only if you know that process is gone.
              </span>
            </Space>
          </div>
        )}
        {errors.length > 0 && (
          <Alert type="error" showIcon title="Fix the fields to build the command" description={errors.join("; ")} />
        )}
        {errors.length === 0 && (
          <>
            <div>
              <Typography.Text strong>In this checkout</Typography.Text>
              <CommandLine command={local} />
            </div>
            <div>
              <Typography.Text strong>On this server</Typography.Text>
              {remote === null ? (
                // The CLI does not forward a path on the caller's machine (dogfood F-357): the command is not offered, and the reason is said.
                <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                  Not offered for this draft: <code>--rule</code> and <code>--background-file</code> name files on this machine, which the CLI
                  does not forward to a server. A background can be given as text instead; a run that started with a project rule file is
                  continued in this checkout.
                </Typography.Paragraph>
              ) : (
                <>
                  <CommandLine command={remote} />
                  <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                    The server continues the run from its own project memory and needs the same pir version; its token goes in your config or in{" "}
                    <code>--token</code>.
                  </Typography.Paragraph>
                </>
              )}
            </div>
          </>
        )}
      </Space>
    </Modal>
  );
}
