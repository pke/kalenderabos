import { load } from "cheerio";
import { normalizeEventName } from "./event-identity.js";
import type { SaleEvent } from "./events.js";

export { normalizeEventName } from "./event-identity.js";

const DAY_MS = 86_400_000;
const DATE_RANGE = /^(\d{1,2})\.(\d{1,2})\s*[-–—]\s*(\d{1,2})\.(\d{1,2})$/;
const MAX_EVENT_DAYS = 45;

export interface ParsedSalesPage {
  year: number;
  events: SaleEvent[];
  nextYearEvents?: SaleEvent[];
}

export interface ValidationReport {
  candidateYear: number;
  exactRatio: number;
  recognizableRatio: number;
  rollover: boolean;
}

export interface EventChange {
  before: SaleEvent;
  after: SaleEvent;
}

export interface EventDiff {
  added: SaleEvent[];
  removed: SaleEvent[];
  changed: EventChange[];
}

function utcDate(year: number, month: number, day: number): Date {
  const result = new Date(Date.UTC(year, month - 1, day));
  if (
    result.getUTCFullYear() !== year ||
    result.getUTCMonth() !== month - 1 ||
    result.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: ${day}.${month}.${year}`);
  }
  return result;
}

function compactDate(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll("-", "");
}

function parseCompactDate(value: string): Date {
  if (!/^\d{8}$/.test(value)) {
    throw new Error(`Invalid compact date: ${value}`);
  }
  return utcDate(
    Number(value.slice(0, 4)),
    Number(value.slice(4, 6)),
    Number(value.slice(6, 8)),
  );
}

function exactKey(event: SaleEvent): string {
  return `${normalizeEventName(event.name)}|${event.startDate}|${event.endDate}`;
}

function recognizableKey(event: SaleEvent): string {
  return `${normalizeEventName(event.name)}|${event.startDate.slice(0, 6)}`;
}

function sameEventContent(left: SaleEvent, right: SaleEvent): boolean {
  return (
    left.name === right.name &&
    left.startDate === right.startDate &&
    left.endDate === right.endDate
  );
}

function overlapCount(
  left: readonly SaleEvent[],
  right: readonly SaleEvent[],
  key: (event: SaleEvent) => string,
): number {
  const remaining = new Map<string, number>();
  for (const event of right) {
    remaining.set(key(event), (remaining.get(key(event)) ?? 0) + 1);
  }

  let matches = 0;
  for (const event of left) {
    const value = key(event);
    const count = remaining.get(value) ?? 0;
    if (count > 0) {
      matches += 1;
      remaining.set(value, count - 1);
    }
  }
  return matches;
}

function parseDateRange(
  text: string,
  year: number,
): Pick<SaleEvent, "startDate" | "endDate"> {
  const match = DATE_RANGE.exec(text.trim());
  if (!match) {
    throw new Error(`Invalid date range: ${text}`);
  }

  const [, startDayText, startMonthText, endDayText, endMonthText] = match;
  const startDay = Number(startDayText);
  const startMonth = Number(startMonthText);
  const endDay = Number(endDayText);
  const endMonth = Number(endMonthText);
  const endYear = endMonth < startMonth ? year + 1 : year;
  const start = utcDate(year, startMonth, startDay);
  const endInclusive = utcDate(endYear, endMonth, endDay);
  const endExclusive = new Date(endInclusive.getTime() + DAY_MS);

  return {
    startDate: compactDate(start),
    endDate: compactDate(endExclusive),
  };
}

function sortEvents(events: SaleEvent[]): SaleEvent[] {
  return events.sort(
    (left, right) =>
      left.startDate.localeCompare(right.startDate) ||
      left.endDate.localeCompare(right.endDate) ||
      left.name.localeCompare(right.name),
  );
}

function localDateTime(value: string | undefined): Date {
  const match = /^(20\d{2})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d[+-]\d{2}:\d{2}$/.exec(value ?? "");
  if (!match) {
    throw new Error(`Invalid market-local date: ${value ?? "(missing)"}`);
  }
  // An all-day event belongs to the displayed market date, not the UTC date.
  return utcDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

export function parseSalesPage(html: string, expectedMarket?: string): ParsedSalesPage {
  const $ = load(html);
  if (expectedMarket) {
    const market = $("#calendar-market");
    if (
      market.attr("data-selected-timezone-market") !== expectedMarket ||
      market.find("option[selected]").attr("value") !== expectedMarket
    ) {
      throw new Error(`Source did not select the ${expectedMarket} sales calendar`);
    }

    const yearMatch = /^AliExpress Sales Calendar (20\d{2})$/i.exec(
      $("#calendar-title").text().replace(/\s+/g, " ").trim(),
    );
    if (!yearMatch) throw new Error("Could not determine sales calendar year");
    const year = Number(yearMatch[1]);

    function readRows(selector: string, idAttribute: string, rowYear: number): SaleEvent[] {
      const events = new Map<string, SaleEvent>();
      $(selector).each((_, element) => {
        const row = $(element);
        const state = row.attr("data-calendar-state");
        if (state === "forecast") return; // Estimated dates are never imported.
        if (!["ended", "active", "planned", "warmup"].includes(state ?? "")) {
          throw new Error(`Unexpected sales calendar state: ${state}`);
        }
        // Only confirmed, not historical, entries from the adjacent-year preview.
        if (idAttribute === "data-forecast-event" && state === "ended") return;
        const id = row.attr(idAttribute);
        const name = row.find(".scal-name").text().replace(/\s+/g, " ").trim();
        if (!id?.startsWith(`${expectedMarket!.toLowerCase()}-`) || !name) {
          throw new Error("Sales calendar row has a missing name or wrong market ID");
        }
        const mainPhase = row.find(".scal-main-phase");
        const times = mainPhase.find("time");
        if (state === "warmup" && !mainPhase.length) {
          throw new Error("Warm-up row has no sale phase");
        }
        const start = localDateTime(
          (mainPhase.length ? times.first() : row.find(".scal-start time")).attr("datetime"),
        );
        const end = localDateTime(
          (mainPhase.length ? times.eq(1) : row.find(".scal-end time")).attr("datetime"),
        );
        if (start.getUTCFullYear() !== rowYear) {
          throw new Error(`Sales calendar row is outside ${rowYear}: ${name}`);
        }
        const event = {
          name,
          startDate: compactDate(start),
          endDate: compactDate(new Date(end.getTime() + DAY_MS)),
        };
        const existing = events.get(id);
        if (existing && !sameEventContent(existing, event)) {
          throw new Error(`Conflicting sales calendar rows for ${id}`);
        }
        events.set(id, event);
      });
      return sortEvents([...events.values()]);
    }

    const events = readRows("#schedule table tr[data-calendar-row]", "data-event-id", year);
    if (!events.length) throw new Error("Sales calendar table contains no events");
    const nextYearEvents = readRows(
      "#forecast-preview section[data-forecast-month] table tr[data-forecast-event]",
      "data-forecast-event",
      year + 1,
    );
    return { year, events, ...(nextYearEvents.length ? { nextYearEvents } : {}) };
  }
  const heading = $("h1").first().text().replace(/\s+/g, " ").trim();
  const yearMatch = /sales calendar for\s+(20\d{2})/i.exec(heading);
  if (!yearMatch) {
    throw new Error("Could not determine sales calendar year");
  }
  const year = Number(yearMatch[1]);

  const table = $("table")
    .filter((_, element) => {
      const headers = $(element)
        .find("th")
        .map((__, header) => $(header).text().trim().toLowerCase())
        .get();
      return headers.includes("name") && headers.includes("date");
    })
    .first();

  if (table.length === 0) {
    throw new Error("Could not find the sales calendar table");
  }

  const events: SaleEvent[] = [];
  table.find("tr").each((_, row) => {
    const cells = $(row)
      .find("td")
      .map((__, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get();
    if (cells.length === 0) return;
    if (cells.length < 2) {
      throw new Error("Sales calendar row has too few cells");
    }

    const name = cells.at(-2) ?? "";
    const rangeText = cells.at(-1) ?? "";
    if (!name) {
      throw new Error("Sales calendar row has an empty event name");
    }
    events.push({ name, ...parseDateRange(rangeText, year) });
  });

  if (events.length === 0) {
    throw new Error("Sales calendar table contains no events");
  }

  return { year, events: sortEvents(events) };
}

// The new source is not a drop-in replacement for the previously published
// year. Keep history and never treat a missing row as a cancellation.
export function reconcileGermanSales(
  previous: readonly SaleEvent[],
  parsed: ParsedSalesPage,
  now: Date,
): readonly SaleEvent[] {
  if (parsed.year !== Number(previous[0]?.startDate.slice(0, 4))) {
    return parsed.events; // The normal validator still governs year rollover.
  }
  validateEventRows(parsed.events);
  if (
    parsed.events.length < Math.ceil(previous.length * 0.6) ||
    parsed.events.length > Math.max(previous.length * 2, 60) ||
    overlapCount(previous, parsed.events, exactKey) / previous.length < 0.5
  ) {
    throw new Error("German source is incomplete or does not match the published calendar");
  }

  const month = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
  }).format(now).replace("-", "");
  const merged = [...previous];
  for (const event of parsed.events) {
    if (event.startDate.slice(0, 6) < month) continue;
    const key = recognizableKey(event);
    const matches = previous.filter((entry) => recognizableKey(entry) === key);
    if (
      matches.length > 1 ||
      parsed.events.filter((entry) => recognizableKey(entry) === key).length > 1
    ) {
      throw new Error(`Ambiguous sales calendar identity: ${key}`);
    }
    const existing = matches[0];
    if (existing) {
      // Preserve the published name as well as the month (both contribute to the UID).
      merged[merged.indexOf(existing)] = { ...event, name: existing.name };
    } else if (!previous.some((entry) =>
      normalizeEventName(entry.name) === normalizeEventName(event.name) &&
      entry.startDate < event.endDate && event.startDate < entry.endDate
    )) {
      merged.push(event);
    }
  }
  return sortEvents(merged);
}

// German schedules are published incrementally around New Year. Keep the
// existing full-year validator for the original year and legacy sources;
// this separate path can only append confirmed near-term rows or revise a
// matching not-yet-started sale, never remove an event or replace a year.
export function prepareGermanUpdate(
  previous: readonly SaleEvent[],
  parsed: ParsedSalesPage,
  now: Date,
): { candidate: readonly SaleEvent[]; validation: ValidationReport } {
  const localDay = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now).replaceAll("-", "");
  const year = Number(localDay.slice(0, 4));
  const month = localDay.slice(0, 6);
  const nextMonth = compactDate(new Date(Date.UTC(year, Number(month.slice(4)), 1))).slice(0, 6);
  if (parsed.year < year - 1 || parsed.year > year + 1 ||
      (parsed.year === year + 1 && !nextMonth.startsWith(String(year + 1)))) {
    throw new Error("German schedule year is unrelated to the Berlin calendar month");
  }

  validateEventRows(parsed.events);
  const earliest = previous[0] ? Number(previous[0].startDate.slice(0, 4)) : parsed.year;
  const baseline = previous.filter((event) => event.startDate.startsWith(String(earliest)));
  let candidate = [...previous];
  let baselineValidation: ValidationReport | undefined;
  if (!previous.length) {
    // A partial schedule must not bootstrap an empty feed.
    baselineValidation = validateCandidate([], parsed.events, now);
    candidate = [...parsed.events];
  } else if (parsed.year === earliest && parsed.year === year) {
    const reconciled = reconcileGermanSales(baseline, parsed, now);
    baselineValidation = validateCandidate(baseline, reconciled, now);
    candidate = [...reconciled, ...previous.filter((event) => !event.startDate.startsWith(String(earliest)))];
  }

  const sources = [
    { year: parsed.year, events: parsed.events },
    { year: parsed.year + 1, events: parsed.nextYearEvents ?? [] },
  ];
  const eligible = sources.filter((source) =>
    source.year > earliest && source.year >= year && source.year <= Number(nextMonth.slice(0, 4)),
  );
  if (!baselineValidation && !eligible.some((source) => source.year === year && source.events.length) &&
      !(parsed.year === year + 1 && eligible.some((source) => source.events.length))) {
    throw new Error("German source has no confirmed schedule for the current year");
  }

  let incrementalCount = 0;
  let incrementalAdded = 0;
  for (const source of eligible) {
    if (!source.events.length) continue;
    validateEventRows(source.events);
    const nearTerm = source.events.filter((event) => {
      if (!event.startDate.startsWith(String(source.year))) throw new Error("Unexpected incremental source year");
      const eventMonth = event.startDate.slice(0, 6);
      return eventMonth >= month && eventMonth <= nextMonth;
    });
    incrementalCount += nearTerm.length;
    if (incrementalCount > 24) throw new Error("Implausible incremental sales count");
    const seen = new Set<string>();
    for (const event of nearTerm) {
      const key = recognizableKey(event);
      if (seen.has(key)) throw new Error(`Ambiguous sales calendar identity: ${key}`);
      seen.add(key);
      const matches = candidate.filter((entry) => recognizableKey(entry) === key);
      if (matches.length > 1) throw new Error(`Ambiguous sales calendar identity: ${key}`);
      const existing = matches[0];
      if (existing) {
        if (existing.startDate > localDay && event.startDate > localDay) {
          candidate[candidate.indexOf(existing)] = { ...event, name: existing.name };
        }
      } else if (!candidate.some((entry) =>
        normalizeEventName(entry.name) === normalizeEventName(event.name) &&
        entry.startDate < event.endDate && event.startDate < entry.endDate
      )) {
        candidate.push(event);
        incrementalAdded += 1;
      }
    }
  }

  if (!baselineValidation && !incrementalCount) {
    throw new Error("German source has no confirmed near-term sales");
  }
  if (!candidate.length) throw new Error("Candidate calendar is empty");
  validateEventRows(candidate);
  const diff = diffEvents(previous, candidate);
  if (diff.removed.length || incrementalAdded > 24) {
    throw new Error("Incremental calendar may not remove events or grow implausibly");
  }
  return {
    candidate: sortEvents(candidate),
    validation: {
      candidateYear: Number(candidate.map((event) => event.startDate.slice(0, 4)).sort().at(-1)),
      exactRatio: previous.length ? overlapCount(previous, candidate, exactKey) / previous.length : 0,
      recognizableRatio: previous.length ? overlapCount(previous, candidate, recognizableKey) / previous.length : 0,
      rollover: candidate.some((event) => Number(event.startDate.slice(0, 4)) >
        Math.max(earliest, ...previous.map((old) => Number(old.startDate.slice(0, 4))))),
    },
  };
}

function validateEventRows(candidate: readonly SaleEvent[]): void {
  if (candidate.length === 0) {
    throw new Error("Candidate calendar is empty");
  }

  const duplicateKeys = new Set<string>();
  for (const event of candidate) {
    const start = parseCompactDate(event.startDate);
    const end = parseCompactDate(event.endDate);
    const durationDays = (end.getTime() - start.getTime()) / DAY_MS;
    if (durationDays <= 0 || durationDays > MAX_EVENT_DAYS) {
      throw new Error(
        `Implausible event duration for ${event.name}: ${durationDays} days`,
      );
    }

    const key = exactKey(event);
    if (duplicateKeys.has(key)) {
      throw new Error(`Duplicate event: ${event.name}`);
    }
    duplicateKeys.add(key);
  }

}

export function validateCandidate(
  previous: readonly SaleEvent[],
  candidate: readonly SaleEvent[],
  now: Date,
): ValidationReport {
  validateEventRows(candidate);

  const candidateYears = new Set(
    candidate.map((event) => Number(event.startDate.slice(0, 4))),
  );
  if (candidateYears.size !== 1) {
    throw new Error("Candidate spans multiple start years");
  }
  const candidateYear = [...candidateYears][0];

  if (previous.length === 0) {
    if (candidate.length < 20) {
      throw new Error("Initial calendar must contain at least 20 events");
    }
    return {
      candidateYear,
      exactRatio: 0,
      recognizableRatio: 0,
      rollover: true,
    };
  }

  const maximumCandidateCount = Math.max(previous.length * 2, 60);
  if (candidate.length > maximumCandidateCount) {
    throw new Error(
      `Rejected implausible event-count growth: ${previous.length} to ${candidate.length}`,
    );
  }

  const previousYear = Number(previous[0].startDate.slice(0, 4));
  const rolloverWindow = [10, 11, 0, 1].includes(now.getUTCMonth());
  const rollover = candidateYear === previousYear + 1;

  if (rollover) {
    if (!rolloverWindow || candidate.length < 20) {
      throw new Error("Rejected implausible year rollover");
    }
    const currentYear = now.getUTCFullYear();
    if (candidateYear !== currentYear && candidateYear !== currentYear + 1) {
      throw new Error(
        `Rollover year ${candidateYear} is unrelated to current year ${currentYear}`,
      );
    }
    const coveredMonths = new Set(
      candidate.map((event) => event.startDate.slice(4, 6)),
    );
    if (coveredMonths.size < 9) {
      throw new Error(
        `Rollover calendar has insufficient month coverage: ${coveredMonths.size}`,
      );
    }
    const startTimes = candidate.map((event) =>
      parseCompactDate(event.startDate).getTime(),
    );
    const spanDays =
      (Math.max(...startTimes) - Math.min(...startTimes)) / DAY_MS;
    if (spanDays < 270) {
      throw new Error(`Rollover calendar spans only ${spanDays} days`);
    }
    return {
      candidateYear,
      exactRatio: 0,
      recognizableRatio: 0,
      rollover: true,
    };
  }

  if (candidateYear !== previousYear) {
    throw new Error(
      `Candidate year ${candidateYear} does not match previous year ${previousYear}`,
    );
  }
  if (candidate.length < Math.ceil(previous.length * 0.6)) {
    throw new Error("Candidate contains less than 60% of the previous event count");
  }

  const exactRatio = overlapCount(previous, candidate, exactKey) / previous.length;
  const recognizableRatio =
    overlapCount(previous, candidate, recognizableKey) / previous.length;
  if (exactRatio < 0.5) {
    throw new Error(`Exact overlap is below 50%: ${exactRatio}`);
  }
  if (recognizableRatio < 0.7) {
    throw new Error(
      `Recognizable name/month overlap is below 70%: ${recognizableRatio}`,
    );
  }

  return {
    candidateYear,
    exactRatio,
    recognizableRatio,
    rollover: false,
  };
}

export function eventsEqual(
  left: readonly SaleEvent[],
  right: readonly SaleEvent[],
): boolean {
  return (
    left.length === right.length &&
    left.every((event, index) => sameEventContent(event, right[index]))
  );
}

export function diffEvents(
  previous: readonly SaleEvent[],
  candidate: readonly SaleEvent[],
): EventDiff {
  const groupByIdentity = (events: readonly SaleEvent[]) => {
    const groups = new Map<string, SaleEvent[]>();
    for (const event of events) {
      const identity = recognizableKey(event);
      const group = groups.get(identity) ?? [];
      group.push(event);
      groups.set(identity, group);
    }
    return groups;
  };

  const oldGroups = groupByIdentity(previous);
  const newGroups = groupByIdentity(candidate);
  const identities = new Set([...oldGroups.keys(), ...newGroups.keys()]);
  const added: SaleEvent[] = [];
  const removed: SaleEvent[] = [];
  const changed: EventChange[] = [];

  for (const identity of identities) {
    const oldRemaining = [...(oldGroups.get(identity) ?? [])];
    const newRemaining = [...(newGroups.get(identity) ?? [])];

    for (let oldIndex = oldRemaining.length - 1; oldIndex >= 0; oldIndex -= 1) {
      const newIndex = newRemaining.findIndex((event) =>
        sameEventContent(oldRemaining[oldIndex], event),
      );
      if (newIndex >= 0) {
        oldRemaining.splice(oldIndex, 1);
        newRemaining.splice(newIndex, 1);
      }
    }

    while (oldRemaining.length > 0 && newRemaining.length > 0) {
      changed.push({
        before: oldRemaining.shift()!,
        after: newRemaining.shift()!,
      });
    }
    removed.push(...oldRemaining);
    added.push(...newRemaining);
  }

  return { added, removed, changed };
}

export function renderEventsModule(
  events: readonly SaleEvent[],
  sourceUrl: string,
  scrapedAt: Date,
): string {
  const rows = events
    .map(
      (event) =>
        `  { name: ${JSON.stringify(event.name)}, startDate: ${JSON.stringify(event.startDate)}, endDate: ${JSON.stringify(event.endDate)} },`,
    )
    .join("\n");

  return `export interface SaleEvent {
  name: string;
  startDate: string; // YYYYMMDD
  endDate: string; // YYYYMMDD (exclusive for iCal)
}

// Generated from ${sourceUrl} on ${scrapedAt.toISOString().slice(0, 10)}
export const events: SaleEvent[] = [
${rows}
];
`;
}
