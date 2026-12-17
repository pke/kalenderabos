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
updater ignores warm-ups and forecasts. For the same year, it applies the
current Berlin month and later, keeps published history and missing entries,
and validates the result before writing either output. A next-year schedule
must pass the existing rollover checks before replacing the current year.
