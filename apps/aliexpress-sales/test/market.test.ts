import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SaleEvent } from "../lib/events.js";
import { generateICal } from "../lib/ical.js";
import { parseSalesPage, reconcileGermanSales, validateCandidate } from "../lib/scrape.js";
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
