import { describe, expect, it } from "vitest";
import { messageView, noticeRows, splitNotice } from "../src/inbox.js";
import { noticeViews } from "../src/notice.js";

const notice = (text: string) =>
  noticeViews({ customType: "inbox_notice", content: text, display: true, details: { count: 1 } });

describe("inbox notices as rows", () => {
  it("an agent message is one row: who it is from, its first line, the whole text, a link to a subagent", () => {
    const [row, ...more] = notice(
      "[inbox 10:57 UTC] 1 new message (agent-message); shown below and marked read; total waiting: 0.\n\n[agent-message from child:w1-docs-rewrite]\n\nv0.2.7 commit b269299.\nNot pushed.",
    );
    expect(more).toEqual([]);
    expect(row).toMatchObject({
      title: "From w1-docs-rewrite",
      headline: "v0.2.7 commit b269299.",
      glyph: "Mail",
      text: "v0.2.7 commit b269299.\nNot pushed.",
      args: { class: "agent-message", from: "w1-docs-rewrite", relation: "child" },
    });
    expect(notice("[inbox 1] x\n\n[agent-message from alpha]\n\nhi")[0]).toMatchObject({ title: "From alpha" });
  });
  it("a message from the parent, which the daemon addresses by session id, is from parent", () => {
    expect(notice("[inbox] x\n\n[agent-message from 01a240e0-c389-73fa-a0d1-af5dfdeaf0c6]\n\nrun it")[0]).toMatchObject(
      {
        title: "From parent",
        args: { from: "parent" },
      },
    );
  });
  it("two messages in one notice are two rows; three replies are one burst row with each under its sender", () => {
    const two = notice(
      '[inbox 10:00 UTC] 2 new messages; 2 shown below and marked read; total waiting: 0.\n\n[agent-message from child:a]\n\none\n\n[bash-done pid:5 exit:1]\n\nCommand: "false"\nboom',
    );
    expect(two.map((r) => r.title)).toEqual(["From a", "Background command failed"]);
    const burst = notice(
      "[inbox] 3 new\n\n[agent-message from child:a]\n\nx\n\n[agent-message from child:b]\n\ny\n\n[agent-message from child:c]\n\nz",
    );
    expect(burst).toHaveLength(1);
    expect(burst[0]).toMatchObject({ title: "3 replies", headline: "a, b, c" });
    expect(burst[0]!.text).toContain("**b**\n\ny");
  });
  it("a finished background command or cell names the task it closes and stays quiet when it worked; a failure is red", () => {
    expect(
      messageView({
        class: "bash-done",
        text: '[bash-done pid:54202 exit:0]\n\nCommand: "git ls-remote origin; echo ok"\nok',
      }),
    ).toMatchObject({
      title: "Background command finished",
      headline: "git ls-remote origin; echo ok",
      text: "ok",
      quiet: true,
      task: { taskId: "shell:54202", status: "completed" },
    });
    expect(
      messageView({ class: "bash-done", text: '[bash-done pid:1 exit:2]\n\nCommand: "npm test"\nfail' }),
    ).toMatchObject({
      title: "Background command failed",
      headline: "npm test \u00b7 exit 2",
      failed: true,
      exitCode: 2,
    });
    expect(
      messageView({ class: "cell-done", text: "[cell-done id:771a4f1b-1 status:ok duration:150.0s]\n\n120 True" }),
    ).toMatchObject({
      title: "Background cell finished",
      headline: "150.0s",
      task: { taskId: "cell:771a4f1b-1", status: "completed" },
      quiet: true,
    });
    expect(messageView({ class: "cell-done", text: "[cell-done id:9 status:error duration:1s]\n\nx" })).toMatchObject({
      failed: true,
    });
  });
  it("a heartbeat wake, a child that ended without a reply and one that failed", () => {
    expect(
      messageView({ class: "heartbeat", text: "[heartbeat: every 1 minute run#0]\n\nScratch heartbeat: reply beat" }),
    ).toMatchObject({
      title: "Woke up",
      glyph: "Clock",
      headline: "every 1 minute \u00b7 Scratch heartbeat: reply beat",
    });
    expect(
      messageView({
        class: "child-exited",
        text: "[child-exited: no-reply child:vid-launch]\n\nLast assistant text: Rendered.",
      }),
    ).toMatchObject({
      title: "From vid-launch",
      headline: "ended without a reply",
      args: { relation: "child" },
    });
    expect(
      messageView({ class: "child-failed", text: "[child-failed child:lane]\n\nProvider rejected the request (400)" }),
    ).toMatchObject({
      title: "From lane",
      headline: "failed: Provider rejected the request (400)",
      failed: true,
    });
  });
  it("a notice that only counts what waits is muted, and left out when it is only background jobs", () => {
    expect(
      notice(
        "[inbox 07:31-07:32 UTC] 4 new messages (3 cell-done, 1 bash-done); total waiting: 4. Read them with msgs = await rlm.inbox.read().",
      ),
    ).toEqual([]);
    const [mixed] = notice(
      "[inbox 07:31 UTC] 3 new messages (2 agent-message, 1 heartbeat); total waiting: 3. Read them with msgs = await rlm.inbox.read().",
    );
    expect(mixed).toMatchObject({ title: "Inbox", glyph: "Inbox" });
    expect(mixed!.headline).toContain("agent-message");
    expect(
      notice("[inbox reminder] 2 messages still waiting. Read them with msgs = await rlm.inbox.read().")[0],
    ).toMatchObject({
      title: "Inbox reminder",
    });
  });
  it("an unknown class or wording stays as a raw muted row: nothing is lost", () => {
    const [row] = notice("something the daemon never said before");
    expect(row).toMatchObject({
      title: "Inbox message",
      text: "something the daemon never said before",
      args: { class: "unknown" },
    });
    expect(row!.tint).toBeDefined();
    expect(messageView({ class: "future-class", text: "[future-class x]\n\nbody" })).toMatchObject({
      title: "Inbox message",
      text: "[future-class x]\n\nbody",
    });
  });
  it("splits only at a header that starts a block, so a bracket line inside a message stays in it", () => {
    const { messages } = splitNotice(
      "[inbox] n\n\n[agent-message from a]\n\nsee\n[bash-done pid:1 exit:0]\nnot a header\n\n[heartbeat: x run#1]\n\ngo",
    );
    expect(messages.map((m) => m.class)).toEqual(["agent-message", "heartbeat"]);
    expect(messages[0]!.text).toContain("not a header");
  });
  it("noticeRows reads details only for the reminder wording", () => {
    expect(noticeRows("[inbox] x", { class: "reminder", count: 4 })[0]).toMatchObject({
      title: "Inbox reminder",
      headline: "4 waiting",
    });
  });
});
