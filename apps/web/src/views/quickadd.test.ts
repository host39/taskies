import { describe, expect, test } from "@rstest/core";
import type { Token } from "@taskies/wasm";
import { kindName, pieces, shiftIgnored, toContext } from "@web/views/quickadd";

const date: Token = { kind: "date", start: 9, end: 17 };
const time: Token = { kind: "time", start: 18, end: 21 };

describe("pieces", () => {
  test("splits the text around tokens", () => {
    expect(pieces("Call mom tomorrow 6pm", [time, date])).toEqual([
      { text: "Call mom ", start: 0 },
      { text: "tomorrow", start: 9, token: date },
      { text: " ", start: 17 },
      { text: "6pm", start: 18, token: time },
    ]);
  });

  test("plain text is one piece; empty text has none", () => {
    expect(pieces("Hello", [])).toEqual([{ text: "Hello", start: 0 }]);
    expect(pieces("", [])).toEqual([]);
  });
});

describe("shiftIgnored", () => {
  const span = { start: 9, end: 17 };

  test("typing after a range keeps it", () => {
    expect(shiftIgnored("Call mom tomorrow", "Call mom tomorrow 6pm", [span])).toEqual([span]);
  });

  test("typing before a range moves it", () => {
    expect(shiftIgnored("Call mom tomorrow", "Call my mom tomorrow", [span])).toEqual([
      { start: 12, end: 20 },
    ]);
    expect(shiftIgnored("Call mom tomorrow", "Cal mom tomorrow", [span])).toEqual([
      { start: 8, end: 16 },
    ]);
  });

  test("editing inside a range drops it", () => {
    expect(shiftIgnored("Call mom tomorrow", "Call mom tomorrw", [span])).toEqual([]);
  });

  test("clearing the text drops everything", () => {
    expect(shiftIgnored("Call mom tomorrow", "", [span])).toEqual([]);
  });
});

describe("names and context", () => {
  test("every kind has a name", () => {
    expect(kindName("recurrence")).toBe("Repeat");
    expect(kindName("date")).toBe("Due date");
  });

  test("view defaults become the domain's context", () => {
    expect(toContext({ projectId: "p", date: "2026-12-04", labels: ["l"] })).toEqual({
      projectId: "p",
      sectionId: undefined,
      labels: ["l"],
      date: "2026-12-04",
    });
  });
});
