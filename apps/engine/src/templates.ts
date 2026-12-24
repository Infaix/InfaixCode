// Ready-made flows, so a team can start without drawing one first. Each names the teammates it needs;
// the ones you already have (by name) are used as they are.
import type { FlowLine, FlowStep, Teammate } from "./team.ts";

type MateDef = Pick<Teammate, "name" | "job" | "mode">;
type StepDef = Omit<FlowStep, "teammateId"> & { mate?: string };

export interface Template {
  key: string;
  name: string;
  about: string;
  steps: StepDef[];
  lines: FlowLine[];
}

export const MATES: Record<string, MateDef> = {
  builder: { name: "Builder", job: "Writes the code. Reads what is there first, makes the smallest change that works, and tests it.", mode: "accept-edits" },
  reviewer: { name: "Reviewer", job: "Reads changes with fresh eyes and finds what is wrong: bugs, missing cases, unclear code. Changes nothing.", mode: "plan" },
  planner: { name: "Planner", job: "Turns a goal into a short plan: what to change, where, in which order, and how to tell it works. Changes nothing.", mode: "plan" },
  guard: { name: "Security reviewer", job: "Looks for ways the code can be misused: unchecked input, leaked secrets, missing permission checks. Changes nothing.", mode: "plan" },
  tester: { name: "Tester", job: "Finds behaviour that no test covers and says which tests matter most. Changes nothing.", mode: "plan" },
  researcher: { name: "Researcher", job: "Reads the project and gathers facts, each with the file it comes from. Says what is not known.", mode: "plan" },
  writer: { name: "Writer", job: "Writes clear documentation in plain words, for someone who is new to the project.", mode: "accept-edits" },
};

const agent = (id: string, title: string, x: number, y: number, mate: string, prompt: string): StepDef => ({ id, kind: "agent", title, x, y, mate, prompt });
const ask = (id: string, title: string, x: number, y: number, prompt: string): StepDef => ({ id, kind: "approve", title, x, y, prompt });
const go = (from: string, to: string, on: FlowLine["on"] = "pass"): FlowLine => ({ from, to, on });

export const TEMPLATES: Template[] = [
  {
    key: "build-review",
    name: "Build and review",
    about: "A builder does the task, a reviewer checks it, and you decide.",
    steps: [
      agent("build", "Build it", 60, 40, "builder", "Do the task. Read the code around it first. Say which files you changed and why."),
      agent("review", "Review it", 60, 170, "reviewer", "Read the changes that were just made. List real problems with file and line. Do not change any files."),
      ask("ask", "Look at it", 60, 300, "The work and its review are ready. Approve it, or say what should change."),
      agent("fix", "Fix it", 360, 300, "builder", "Fix what was asked for. Say what you changed."),
    ],
    lines: [go("build", "review"), go("review", "ask"), go("ask", "fix", "fail"), go("fix", "review")],
  },
  {
    key: "plan-first",
    name: "Plan, then build",
    about: "You approve the plan before anyone touches the code.",
    steps: [
      agent("plan", "Make a plan", 60, 40, "planner", "Write a plan for the task: the files to change, the steps in order, and how to check the result. Keep it under a page."),
      ask("ok", "Approve the plan", 60, 170, "Read the plan. Approve it, or say what should be different."),
      agent("replan", "Change the plan", 360, 170, "planner", "Change the plan the way you were asked to. Give the whole new plan."),
      agent("build", "Build it", 60, 300, "builder", "Follow the approved plan. Say which files you changed, and where you had to leave the plan."),
      agent("review", "Review it", 60, 430, "reviewer", "Compare the changes with the plan. List what is missing or wrong, with file and line."),
    ],
    lines: [go("plan", "ok"), go("ok", "build"), go("ok", "replan", "fail"), go("replan", "ok"), go("build", "review")],
  },
  {
    key: "until-green",
    name: "Fix until the tests pass",
    about: "Runs your test command, and sends every failure back to be fixed.",
    steps: [
      agent("work", "Do the work", 60, 40, "builder", "Do the task. If there is none, find out why the tests fail and fix the cause. Never delete or weaken a test to make it pass."),
      { id: "test", kind: "check", title: "Run the tests", x: 60, y: 170, command: "" },
      agent("fix", "Fix the failure", 360, 170, "builder", "The tests still fail. Read the output, fix the cause, and say what it was. Never delete or weaken a test."),
      agent("sum", "Sum it up", 60, 300, "reviewer", "The tests pass. Read the changes and sum up in a few lines what was wrong and how it was fixed. Point out anything that looks risky."),
    ],
    lines: [go("work", "test"), go("test", "sum"), go("test", "fix", "fail"), go("fix", "test")],
  },
  {
    key: "bug-hunt",
    name: "Bug hunt",
    about: "Three reviewers look at the same time, one list comes out, and you choose what gets fixed.",
    steps: [
      agent("bugs", "Look for bugs", 40, 40, "reviewer", "Look for real bugs in the part of the project the task names, or in the recent changes when it names none. Give file, line and how it fails."),
      agent("safe", "Look for security holes", 290, 40, "guard", "Look for security problems in the part of the project the task names, or in the recent changes when it names none. Give file, line and how it could be misused."),
      agent("tests", "Look for missing tests", 540, 40, "tester", "Look at the part of the project the task names, or the recent changes when it names none. List the behaviour that no test covers."),
      agent("merge", "Make one list", 290, 170, "planner", "Join the three results into one list, worst first. Drop duplicates and anything you cannot confirm in the code."),
      ask("ask", "Choose what to fix", 290, 300, "Approve to fix the whole list, or send it back with the items you want."),
      agent("some", "Fix what you chose", 540, 300, "builder", "Fix only the items that were asked for in the note. Say what you changed."),
      agent("all", "Fix the list", 290, 430, "builder", "Fix the items on the list, worst first. Say what you changed and what you left."),
    ],
    lines: [go("bugs", "merge"), go("safe", "merge"), go("tests", "merge"), go("merge", "ask"), go("ask", "all"), go("ask", "some", "fail")],
  },
  {
    key: "write-docs",
    name: "Research and write",
    about: "One teammate gathers the facts, one writes, one checks them against the code.",
    steps: [
      agent("find", "Gather the facts", 60, 40, "researcher", "Find everything in this project that matters for the task. List the facts with the file each comes from."),
      agent("write", "Write it", 60, 170, "writer", "Write the document from the facts you were given. Put it in the file the task names, or in docs/ when it names none."),
      agent("check", "Check the facts", 60, 300, "reviewer", "Compare the document with the code. List every statement that is wrong or cannot be confirmed."),
      ask("ask", "Read it", 60, 430, "The document and its check are ready. Approve it, or say what should change."),
      agent("edit", "Edit it", 360, 430, "writer", "Correct what the check found and what was asked for. Say what you changed."),
    ],
    lines: [go("find", "write"), go("write", "check"), go("check", "ask"), go("ask", "edit", "fail"), go("edit", "check")],
  },
];
