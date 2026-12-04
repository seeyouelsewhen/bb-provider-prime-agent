// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const toThread = vi.fn();
let child: string | null = "thr_child";
vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_SourceCode: () => null,
  Markdown: ({ content }: { content: string }) => <div data-testid="md">{content}</div>,
  useBbNavigate: () => ({ toThread }),
  experimental_useRpcQuery: () => ({ data: { threadId: child }, error: null, isFetching: false, refetch: () => {} }),
  useRpc: () => ({ call: async () => null }),
}));
const { CellBody } = await import("../src/ui/cell-body.js");

const props = (args: Record<string, unknown>, output: string) =>
  ({
    row: { id: "r", toolName: "inbox_message" },
    payload: { arguments: args, output },
    presentation: null,
    thread: { id: "t", providerId: "prime" },
    Original: () => <div data-testid="original" />,
  }) as never;
afterEach(cleanup);

describe("a sent message row's body", () => {
  const sent = (messages: object[]) =>
    ({
      row: { id: "r", toolName: "python_repl" },
      payload: { arguments: { code: "await agent_message.send('hi')" }, output: "" },
      presentation: { detail: `prime-sent:${JSON.stringify(messages)}` },
      thread: { id: "t", providerId: "prime" },
      Original: () => <div />,
    }) as never;
  it("shows the message as prose with a link to the subagent, and the code only on request", () => {
    child = "thr_child";
    render(<CellBody {...sent([{ to: "kid", text: "**go**", role: "child", delivered: true }])} />);
    expect(screen.getByTestId("md").textContent).toBe("**go**");
    expect(screen.queryByText(/agent_message\.send/)).toBeNull();
    fireEvent.click(screen.getByText("Open kid"));
    expect(toThread).toHaveBeenCalledWith("thr_child");
    fireEvent.click(screen.getByText("Show code"));
    expect(screen.getByText("Hide code")).toBeTruthy();
  });
  it("names each recipient when one cell sent several messages", () => {
    render(
      <CellBody
        {...sent([
          { to: "a", text: "one", delivered: true },
          { to: "b", text: "two", delivered: false },
        ])}
      />,
    );
    expect(screen.getByText("To a")).toBeTruthy();
    expect(screen.getByText("To b")).toBeTruthy();
  });
});

describe("a refinement outcome row's body", () => {
  it("shows the text without a caption, the default body when there is none", () => {
    const row = (output: string) =>
      ({
        row: { id: "r", toolName: "refinement_outcome" },
        payload: { arguments: {}, output },
        presentation: null,
        thread: { id: "t", providerId: "prime" },
        Original: () => <div data-testid="original" />,
      }) as never;
    render(<CellBody {...row("Deleted local memory: x")} />);
    expect(screen.getByText("Deleted local memory: x")).toBeTruthy();
    cleanup();
    render(<CellBody {...row("")} />);
    expect(screen.getByTestId("original")).toBeTruthy();
  });
});

describe("an inbox message row's body", () => {
  it("shows a reply as Markdown with a link that opens the subagent's thread", () => {
    render(<CellBody {...props({ class: "agent-message", from: "kid", relation: "child" }, "**done**")} />);
    expect(screen.getByTestId("md").textContent).toBe("**done**");
    fireEvent.click(screen.getByText("Open kid"));
    expect(toThread).toHaveBeenCalledWith("thr_child");
  });
  it("shows no link without a thread, a finished command's output as text, and the default body when there is no text", () => {
    child = null;
    const { container } = render(
      <CellBody {...props({ class: "agent-message", from: "kid", relation: "child" }, "x")} />,
    );
    expect(screen.queryByText("Open kid")).toBeNull();
    cleanup();
    render(<CellBody {...props({ class: "bash-done" }, "slept")} />);
    expect(screen.queryByTestId("md")).toBeNull();
    expect(screen.getByText("slept")).toBeTruthy();
    cleanup();
    render(<CellBody {...props({ class: "summary" }, "")} />);
    expect(screen.getByTestId("original")).toBeTruthy();
    expect(container).toBeDefined();
  });
});
