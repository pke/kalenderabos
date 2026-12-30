import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SaleEvent } from "../lib/events.js";
import { generateICal } from "../lib/ical.js";
import { parseSalesPage, prepareGermanUpdate, reconcileGermanSales, validateCandidate } from "../lib/scrape.js";
import { SALES_URL, updateCalendar } from "../lib/update.js";

const time = (date: string, hour: string) => `<time datetime="${date}T${hour}+01:00"></time>`;
const range = (start: string, end: string) =>
  `<td class="scal-start">${time(start, "00:00:00")}</td><td class="scal-end">${time(end, "23:59:59")}</td>`;
const row = (id: string, name: string, cells: string, state = "ended") =>
  `<tr data-calendar-row data-event-id="de-${id}" data-calendar-state="${state}">
    <th><span class="scal-name">${name}</span></th>${cells}</tr>`;
const table = (rows: string) => `<table><tbody>${rows}</tbody></table>`;
const page = (schedule: string, market = "DE", year = 2026) =>
  `<h1 id="calendar-title">AliExpress Sales Calendar ${year}</h1>
   <select id="calendar-market" data-selected-timezone-market="${market}">
     <option value="${market}" selected>${market}</option></select>
   <section id="schedule">${schedule}</section>
   <section id="forecast-preview">${table(row("forecast", "New Year Forecast", range("2027-01-01", "2027-01-07")))}</section>`;

test("reads German local dates, selects the main phase and deduplicates cross-month rows", () => {
  const holiday = row("holiday", "Holiday Sale", `<td>
    <div class="scal-warmup-phase">${time("2026-11-28", "00:00:00")}${time("2026-11-29", "23:59:59")}</div>
    <div class="scal-main-phase">${time("2026-11-30", "00:00:00")}${time("2026-12-03", "23:59:59")}</div>
  </td>`);
  const forecast = row("prediction", "Prediction", "", "forecast");
  assert.deepEqual(parseSalesPage(page(table(holiday) + table(holiday + forecast)), "DE"), {
    year: 2026,
    events: [{ name: "Holiday Sale", startDate: "20261130", endDate: "20261204" }],
  });
});

test("rejects the wrong market, conflicting duplicate rows and invalid dates", () => {
  const holiday = row("holiday", "Holiday Sale", range("2026-12-20", "2026-12-23"));
  const shifted = row("holiday", "Holiday Sale", range("2026-12-21", "2026-12-23"));
  assert.throws(() => parseSalesPage(page(table(holiday), "US"), "DE"), /did not select the DE/);
  assert.throws(() => parseSalesPage(page(table(holiday + shifted)), "DE"), /conflicting/i);
  assert.throws(() => parseSalesPage(page(table(holiday.replace("12-20", "02-30"))), "DE"), /invalid/i);
  assert.throws(() => parseSalesPage(page(table(row("x", "Forecast", "", "forecast")), "DE", 2027), "DE"), /no events/i);
});

const previous: SaleEvent[] = [
  { name: "Choice Day", startDate: "20260701", endDate: "20260708" },
  { name: "Fall Sale", startDate: "20260901", endDate: "20260908" },
  { name: "Cyber Monday", startDate: "20261201", endDate: "20261204" },
  { name: "Christmas Sale", startDate: "20261208", endDate: "20261215" },
];
const now = new Date("2026-11-30T23:05:00Z"); // December in Berlin.
const germany = page(table(
  row("july", "Choice Day", range("2026-07-01", "2026-07-07")) +
  row("fall", "Fall Sale", range("2026-09-01", "2026-09-07")) +
  row("cyber", "Cyber Monday", range("2026-11-30", "2026-12-03")) +
  row("christmas", "Christmas Sale", range("2026-12-07", "2026-12-13")) +
  row("payday", "PayDay", range("2026-12-25", "2026-12-29"), "planned"),
));

test("updates the existing feed without changing IDs or importing history and forecasts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aliexpress-market-"));
  const eventsPath = join(dir, "events.ts");
  const calendarPath = join(dir, "aesales.ics");
  const old = generateICal(previous, now);
  try {
    await writeFile(calendarPath, old);
    const opts = { previousEvents: previous, now, sourceUrl: SALES_URL, eventsPath, calendarPath };
    const result = await updateCalendar({
      ...opts,
      fetchPage: async (url) => {
        assert.equal(new URL(url).searchParams.get("country"), "DE");
        return germany;
      },
    });
    assert.equal(result.eventCount, 5);
    assert.deepEqual(result.diff.removed, []);
    assert.deepEqual(result.diff.changed.map((change) => change.after), [
      { name: "Christmas Sale", startDate: "20261207", endDate: "20261214" },
    ]);
    assert.deepEqual(result.diff.added, [
      { name: "PayDay", startDate: "20261225", endDate: "20261230" },
    ]);
    const updated = await readFile(calendarPath, "utf8");
    const uids = (ics: string) => ics.match(/^UID:.*$/gm) ?? [];
    assert.deepEqual(uids(updated).slice(0, 4), uids(old));
    assert.match(updated, /UID:202612-payday@aliexpress-calendar/);
    const candidate = reconcileGermanSales(previous, parseSalesPage(germany, "DE"), now);
    const repeated = await updateCalendar({ ...opts, previousEvents: candidate, fetchPage: async () => germany });
    assert.equal(repeated.changed, false);
    await assert.rejects(updateCalendar({ ...opts, fetchPage: async () => germany.replaceAll('="DE"', '="US"') }), /did not select/);
    assert.equal(await readFile(calendarPath, "utf8"), updated);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reconciliation cannot mask a thin source or let a partial next year replace this one", () => {
  const oneRow = parseSalesPage(page(table(row("one", "Choice Day", range("2026-07-01", "2026-07-07")))), "DE");
  assert.throws(() => reconcileGermanSales(previous, oneRow, now), /incomplete/);
  const next = parseSalesPage(page(table(row("new", "Choice Day", range("2027-01-01", "2027-01-07"), "planned")), "DE", 2027), "DE");
  const candidate = reconcileGermanSales(previous, next, now);
  assert.throws(() => validateCandidate(previous, candidate, new Date("2027-01-01")), /rollover/);
});

const previewRow = (id: string, name: string, cells: string, state: string) =>
  row(id, name, cells, state).replace('data-calendar-row data-event-id=', 'data-forecast-event=');
const previewPage = (main: string, preview: string, year = 2026) =>
  page(table(main), "DE", year).replace(
    /<section id="forecast-preview">.*<\/section>/s,
    `<section id="forecast-preview"><section data-forecast-month="1">${table(preview)}</section></section>`,
  );
const warmup = `<td>
  <div class="scal-warmup-phase">${time("2026-12-30", "00:00:00")}${time("2026-12-31", "23:59:59")}</div>
  <div class="scal-main-phase">${time("2027-01-01", "00:00:00")}${time("2027-01-07", "23:59:59")}</div>
</td>`;
const localDay = { name: "Local Day", startDate: "20270101", endDate: "20270108" };
const main2026 = previous.map((event, index) => {
  const format = (compact: string) => compact.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
  const last = new Date(Date.parse(format(event.endDate)) - 86_400_000).toISOString().slice(0, 10);
  return row("old-" + index, event.name, range(format(event.startDate), last));
}).join("");
const preview2027 = previewRow("local", "Local Day", warmup, "warmup") +
  previewRow("winter", "Winter Sale", range("2027-01-11", "2027-01-17"), "planned") +
  previewRow("estimate", "Unconfirmed estimate", range("2027-01-22", "2027-01-25"), "forecast");

test("before New Year, confirmed German preview rows append without importing warm-up or estimates", () => {
  const parsed = parseSalesPage(previewPage(main2026, preview2027), "DE");
  assert.deepEqual(parsed.nextYearEvents, [
    localDay, { name: "Winter Sale", startDate: "20270111", endDate: "20270118" },
  ]);
  const result = prepareGermanUpdate(previous, parsed, new Date("2026-12-30T12:00Z"));
  assert.deepEqual(result.candidate.slice(0, previous.length), previous);
  assert.deepEqual(result.candidate.slice(previous.length), parsed.nextYearEvents);
  assert.equal(result.validation.rollover, true);
  assert.deepEqual(prepareGermanUpdate(result.candidate, parsed, new Date("2026-12-31T12:00Z")).candidate, result.candidate);
});

test("January-only main schedule appends, remains idempotent and keeps prior-year UIDs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aliexpress-rollover-"));
  const eventsPath = join(dir, "events.ts");
  const calendarPath = join(dir, "calendar.ics");
  const january = page(table(row("local", "Local Day", warmup, "warmup")), "DE", 2027);
  const ts = new Date("2026-12-31T23:01Z"); // Jan 1 in Berlin.
  const before = generateICal(previous, ts);
  try {
    await writeFile(calendarPath, before);
    const opts = { previousEvents: previous, now: ts, sourceUrl: SALES_URL, eventsPath, calendarPath, fetchPage: async () => january };
    const result = await updateCalendar(opts);
    assert.deepEqual(result.diff, { added: [localDay], removed: [], changed: [] });
    const updated = await readFile(calendarPath, "utf8");
    const blocks = (ics: string) => ics.match(/BEGIN:VEVENT\r\n[\s\S]*?END:VEVENT/g)!;
    assert.deepEqual(blocks(updated).slice(0, previous.length), blocks(before));
    assert.match(updated, /UID:202701-local-day@aliexpress-calendar/);
    const candidate = [...previous, localDay];
    assert.equal((await updateCalendar({ ...opts, previousEvents: candidate })).changed, false);
    assert.equal(await readFile(calendarPath, "utf8"), updated);
    // New month: retain January even if the source omits those rows.
    const february = page(table(row("feb", "Choice Day", range("2027-02-01", "2027-02-07"), "planned")), "DE", 2027);
    const next = await updateCalendar({ ...opts, previousEvents: candidate, now: new Date("2027-02-01T06:00Z"), fetchPage: async () => february });
    assert.equal(next.diff.added.length, 1);
    assert.deepEqual(next.diff.removed, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("old-year main page can still supply January after midnight, but stale or speculative data cannot", () => {
  const jan = new Date("2027-01-01T06:00Z");
  const parsed = parseSalesPage(previewPage(main2026, preview2027), "DE");
  assert.deepEqual(prepareGermanUpdate(previous, parsed, jan).candidate.slice(0, previous.length), previous);
  assert.throws(() => prepareGermanUpdate(previous, parseSalesPage(previewPage(main2026, ""), "DE"), jan), /no confirmed schedule/);
  assert.throws(() => parseSalesPage(previewPage(main2026, preview2027.replace("de-local", "us-local")), "DE"), /wrong market ID/);
  assert.throws(() => prepareGermanUpdate(previous, parseSalesPage(page(table(row("future", "Choice Day", range("2028-01-01", "2028-01-07"), "planned")), "DE", 2028), "DE"), jan), /unrelated/);
  assert.throws(() => prepareGermanUpdate([], parseSalesPage(page(table(row("local", "Local Day", warmup, "warmup")), "DE", 2027), "DE"), jan), /at least 20 events/);
});

test("thin same-year source remains rejected and new-year ambiguous rows are rejected", () => {
  const one = row("one", "Choice Day", range("2026-07-01", "2026-07-07"));
  assert.throws(() => prepareGermanUpdate(previous, parseSalesPage(previewPage(one, preview2027), "DE"), now), /incomplete/);
  const duplicate = row("other", "Local Day", range("2027-01-10", "2027-01-12"), "planned");
  assert.throws(() => prepareGermanUpdate(previous, parseSalesPage(page(table(row("local", "Local Day", warmup, "warmup") + duplicate), "DE", 2027), "DE"), new Date("2027-01-01")), /ambiguous/i);
});

test("future corrections preserve identity, past sales and beyond-horizon rows are left alone", () => {
  const prior = [...previous, localDay, { name: "Winter Sale", startDate: "20270111", endDate: "20270118" }];
  const schedule = page(table(
    row("local", "Local Day", range("2027-01-02", "2027-01-06"), "active") +
    row("winter", "Winter Sale", range("2027-01-12", "2027-01-17"), "planned") +
    row("future", "Much Later", range("2027-04-01", "2027-04-07"), "planned")
  ), "DE", 2027);
  const result = prepareGermanUpdate(prior, parseSalesPage(schedule, "DE"), new Date("2027-01-08"));
  assert.deepEqual(result.candidate, [...previous, localDay, { name: "Winter Sale", startDate: "20270112", endDate: "20270118" }]);
  const uids = (ics: string) => ics.match(/^UID:.*$/gm);
  assert.deepEqual(uids(generateICal(prior)), uids(generateICal(result.candidate)));
});
