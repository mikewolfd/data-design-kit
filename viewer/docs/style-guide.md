# DDK style guide

The guide is a small Astro and React app in `style-guide/`. It holds the tokens, components, states, voice rules and publisher theming, and it proves them on six working screens: home, search, dataset, table, connections and sources. It does not change the running viewer.

```sh
cd viewer
npm run guide:dev     # http://127.0.0.1:4330
npm run guide:build   # static files in work/style-guide
npm run guide:test    # accessibility, reflow and behaviour, against the build
```

A site starts from one of four themes: Plum (the default), Harbor, Grove or Newsprint. The first in `palettes.ts` is the default. The guide ships all four and adds a switch in the footer; a real site ships one. Add `?theme=harbor` to any page to open it in that theme, and `mode=light` or `mode=dark` to set its appearance. Without a choice, pages follow the device.

Set `CHROMIUM_PATH` to test with a browser that is already installed.

## Where things are

| Part | File |
| --- | --- |
| Themes: every color, in light and dark | `src/data/palettes.ts` |
| Type, space, line and motion tokens | `src/styles/tokens.css` |
| Layout and component styles | `src/styles/base.css` |
| Components | `src/components/` |
| Rules for turning metadata into words | `src/data/words.ts` |
| Joins, trails and shared things | `src/data/graph.ts` |
| Which picture a dataset leads with, and its map | `src/data/map.ts`, `src/components/DatasetPage.astro` |
| Which publisher colors are accepted | `src/data/theme.ts` |
| Screens | `src/pages/` |

## Rules that matter most

1. Lead every dataset with one large picture. Use the first that the data allows: rows over time, its place on the map, how its column names begin, or what one row holds. With none of those, say what is missing. Never make up an example.
2. One color draws the data and the links. A second appears only against it, and position always says the same thing.
3. Lines carry meaning. Thin divides, medium begins, thick connects, dotted stops.
4. “No matches” appears only when every catalog answered. Otherwise the page says it could not finish, names who was silent and offers to ask again.
5. Draw only links that a publisher has stated. Say when nobody has measured how many rows match.
6. Warn only when it could change someone's decision.

## Data in the guide

Pages are built from the catalog captures in `fixtures/applications`: `spicy-regs` (its 223 current definitions), `congress-authored` and `hard-cases`. A build note at the end of a title, such as “native output definition”, is dropped from display. A table name standing in for a title is shown in words, with the exact name beside the columns.

`src/data/votes.json` is the only row data: 132 U.S. Senate votes, numbers 209 to 340 of 2026, read from the vote menu on senate.gov on December 22, 2026. The vote titles are shortened. The catalog fixtures hold no real rows, so this is a labelled sample and not a reader.

The two joins between Spicy Regs and Congressional Tech follow the `bill-id` and `bioguide-id` identifiers listed in `deploy/spicygov/federation.json`.

## Not proven yet

- A picture for data that has rows but no dates is not designed.
- No newcomer has been timed on the two-minute test.
- No blind comparison with Hugging Face Datasets, Our World in Data or Kaggle has been run.
- Accessibility was checked by axe and by browser tests. No screen reader was used.
- Download, SQL and citation are drawn and do nothing.
- The viewer's own theme file still takes ten colors. Moving it to one color is separate work.
