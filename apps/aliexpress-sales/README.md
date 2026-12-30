# AliExpress Sales Calendar

Subscribable iCalendar feed of AliExpress promotional events, published at
`https://kalenderabos.de/aesales/`.

```bash
pnpm run build
pnpm run test
pnpm run update
```

Source assets live in `public/`. The website and `aesales.ics` are generated in
`www/`. The feed is published at `https://kalenderabos.de/aesales.ics`.

The updater requires the Germany market at `https://en.ali-shop.net/sales?country=DE`.
Dates are all-day in the source market, with the ICS end date exclusive. The
updater uses the sale phase, not warm-up dates, and excludes estimated
forecasts. For the original year, it applies the current Berlin month and
later and retains the existing continuity checks.

New-year schedules are often incomplete. Confirmed rows (scheduled, active,
or in warm-up) from the selected German market's next-year preview, or
confirmed rows in a new-year main schedule, are merged for the current and
following Berlin month only. Existing years and missing rows remain in the
feed; a sale already started is not changed by the incremental path. A
future sale can be corrected within the same name/month identity without
changing its UID. Estimated rows, conflicting identities, wrong markets,
implausible dates or excessive growth are rejected or excluded before
writing. The legacy full-year replacement validator is unchanged; the
incremental path cannot replace a year or bootstrap an empty feed from a
partial schedule.
