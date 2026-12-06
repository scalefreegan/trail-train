import { test } from "node:test";
import assert from "node:assert/strict";
import { mapCalendarList } from "./calendar-list.mjs";

test("mapCalendarList: primary first, renamed calendars keep the athlete's name, deleted ones go", () => {
  const out = mapCalendarList([
    { id: "z@group.calendar.google.com", summary: "Work" },
    { id: "kids@group.calendar.google.com", summary: "abc123", summaryOverride: "Family" },
    { id: "me@example.com", summary: "me@example.com", primary: true },
    { id: "gone@group.calendar.google.com", summary: "Old", deleted: true },
    { summary: "no id" },
    null,
  ]);
  assert.deepEqual(out, [
    { id: "me@example.com", name: "me@example.com", primary: true },
    { id: "kids@group.calendar.google.com", name: "Family", primary: false },
    { id: "z@group.calendar.google.com", name: "Work", primary: false },
  ]);
});

test("mapCalendarList: anything that is not a list is no calendars", () => {
  assert.deepEqual(mapCalendarList(undefined), []);
  assert.deepEqual(mapCalendarList({ items: [] }), []);
});
