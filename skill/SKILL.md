---
name: bb
description: bb host tools for the bb thread this session runs in. Ask the user a native question, list and run the thread's bb tools, send a progress note.
disable-model-invocation: true
---

# bb

Available in Prime sessions connected to a bb thread, including connected subagent threads. Outside bb, calls raise
`RuntimeError`. Subagents can use bb tools, but must ask their parent rather than call `ask_user` or `ask_form`.

    answer = await bb.ask_user("Deploy to prod?", options=["yes", "no"])
    print(answer)
    tools = await bb.tools()
    text = await bb.call("update_environment_directory", {"directory": "/path"})
    await bb.notify("halfway through the migration")

- `ask_user(question, options=None, allow_free_text=True)` shows bb's question form and blocks until the user answers; returns the selected options joined with ", ", else the free text. At most 4 options. Keep option labels short (1-4 words) and put details in the description: the label is the value the user gives.
- `ask_form(questions)` asks several questions in one card and returns a dict keyed by question ID. Each question
  needs `id` and `prompt`; it can also set `header`, `options`, `multi`, `required` and `free_text`.
- `plan(steps)` updates the bb plan panel. Send the full list each time; each step is a string or
  `{"step": "…", "status": "pending" | "active" | "completed" | "failed"}`.
- `tools()` returns the bb tools of this thread as `[{"name", "description", "inputSchema"}]`.
- `call(name, args)` runs a bb tool and returns its text result; a failed call raises `RuntimeError` with the tool's message.
- `notify(text)` shows a progress line on the running cell in the bb transcript.

## How a slow answer reaches you

`ask_user` blocks the Python cell on the bridge socket. When the user takes longer than the cell timeout (60 s by default), prime backgrounds the cell; the thread stays running (not idle) while the question is open. When the user answers, the cell completes and its `[cell-done]` notice, carrying the cell's output, wakes the session in a new turn. So make the cell's output carry the answer (`print(answer)` or end the cell with the expression) and keep the rest of the work for the cell that runs after the wake.

## What happens to an open question (bb 0.51, observed)

- The question is a bb pending interaction bound to the turn that asked it. It is not cancelled when the cell ends or when the turn ends; it was answered minutes later with `bb thread interactions answer <interactionId> <threadId> --choice q=<value>`, and the `AskUserQuestion` row then completes in the turn that asked.
- While a question is open, bb refuses new prompts to the thread: `bb thread tell` queues the message (waiting on the interaction) instead of starting a turn, and it dispatches as soon as the question is answered. Ask only when the next thing you need is the user's answer.
- bb cancels the question when the thread is stopped/interrupted, deleted, or when the bridge process exits (`ask_user` then raises `RuntimeError`). A question cannot be raised outside a turn, so `ask_user` only works from a running cell.

## What the module does on its own (bb threads only)

- Cell output streams to bb: each flushed chunk of `sys.stdout`/`sys.stderr` written during a cell is also sent to the bridge in 100 ms batches (at most 64 KiB per cell), and the running cell's row shows the tail of the output. The kernel's own output capture is untouched.
- Every successful `edit()` is reported to the bridge as it happens, so the file change row appears even when the cell is later backgrounded.

The module is pre-imported when a kernel starts; after the skill is updated, running kernels keep the old module until they restart.
