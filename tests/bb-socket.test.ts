import { describe, expect, it } from "vitest";
import {
  optionList,
  bbToolClose,
  bbToolOpen,
  formAnswers,
  formQuestions,
  planSteps,
  userForm,
} from "../src/bridge/bb-socket.js";

describe("bb.plan", () => {
  it("takes plain strings (pending) and {step, status}", () => {
    expect(planSteps(["read", { step: "write", status: "active" }])).toEqual([
      { step: "read", status: "pending" },
      { step: "write", status: "active" },
    ]);
  });
  it("refuses an empty list and a bad status with a message the agent can act on", () => {
    expect(() => planSteps([])).toThrow(/non-empty/);
    expect(() => planSteps([{ step: "x", status: "doing" }])).toThrow(/pending\|active/);
  });
});

describe("bb.ask_form", () => {
  const questions = formQuestions([
    {
      id: "db",
      prompt: "Which database?",
      header: "Database",
      options: ["pg", { label: "sqlite", description: "file based" }],
    },
    { id: "features", prompt: "Which features?", multi: true, options: ["a", "b"], required: false },
    { prompt: "Anything else?" },
  ]);
  it("maps to bb's full user_question shape: short label, option descriptions, multi-select, required, free text", () => {
    const payload = userForm(questions);
    expect(payload.questions).toEqual([
      {
        id: "db",
        prompt: "Which database?",
        shortLabel: "Database",
        multiSelect: false,
        allowFreeText: false,
        required: true,
        options: [
          { value: "pg", label: "pg" },
          { value: "sqlite", label: "sqlite", description: "file based" },
        ],
      },
      {
        id: "features",
        prompt: "Which features?",
        shortLabel: "Which features",
        multiSelect: true,
        allowFreeText: false,
        required: false,
        options: [
          { value: "a", label: "a" },
          { value: "b", label: "b" },
        ],
      },
      {
        id: "q3",
        prompt: "Anything else?",
        shortLabel: "Anything else",
        multiSelect: false,
        allowFreeText: true,
        required: true,
      },
    ]);
  });
  it("answers each question: a string, or a list for a multi-select", () => {
    const resolution = {
      kind: "user_answer",
      answers: {
        db: { selected: ["sqlite"] },
        features: { selected: ["a", "b"] },
        q3: { selected: [], freeText: "no" },
      },
    };
    expect(formAnswers(resolution, questions)).toEqual({ db: "sqlite", features: ["a", "b"], q3: "no" });
  });
  it("refuses duplicate ids and options without a label", () => {
    expect(() =>
      formQuestions([
        { id: "a", prompt: "x" },
        { id: "a", prompt: "y" },
      ]),
    ).toThrow(/twice/);
    expect(() => formQuestions([{ prompt: "x", options: [{ description: "d" }] }])).toThrow(/label/);
  });
});

describe("bb tool rows", () => {
  const own = { icon: { glyph: "Code" }, label: { pending: "Moving", completed: "Moved" } };
  it("use the presentation the tool came with, else bb's default", () => {
    expect(bbToolOpen({ providerItemId: "a" }, "move", {}, "t", own)).toMatchObject({ presentation: own });
    expect(bbToolClose({ providerItemId: "a" }, "move", {}, { content: "ok" }, "t", own)).toMatchObject({
      presentation: own,
    });
    expect(bbToolOpen({ providerItemId: "a" }, "move", {}, "t")).toMatchObject({
      presentation: { label: { pending: "bb: move", completed: "bb: move" } },
    });
  });
});

describe("bb.ask_user options", () => {
  it("accept plain strings and {label, description}, as the agent sends them", () => {
    expect(optionList(["a", { label: "b", description: "bee" }], "q")).toEqual([
      { label: "a" },
      { label: "b", description: "bee" },
    ]);
    expect(optionList(undefined, "q")).toBeUndefined();
    expect(() => optionList([{ description: "x" }], "q")).toThrow(/label/);
  });
});
