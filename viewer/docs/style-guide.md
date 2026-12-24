# DDK style guide

The guide is a small Astro and React app in `style-guide/`. It holds the tokens, components, states, voice rules and publisher theming, and it proves them on nine working screens: home, search, dataset, table, ask, follow, connections, changes and sources. `whole.html` shows how they fit together and where each tool of the old viewer went. `states.html` lists the ways a page can end and the words for each one, and `parts.html` holds the smaller parts. The guide does not change the running viewer. The nine-screen design was agreed on December 22, 2026, and the viewer now has all nine screens.

The [content guide](content-guide.md) owns the wording rules. Follow it where a sample here says something different.

```sh
cd viewer
npm run guide:dev     # http://127.0.0.1:4330
npm run guide:build   # static files in work/style-guide
npm run guide:test    # accessibility, reflow and behaviour, against the build
```

A site starts from one of four themes: Grove (the default), Plum, Harbor or Newsprint. The first in `palettes.ts` is the default. The guide ships all four and adds a switch in the footer; a real site ships one. Add `?theme=harbor` to any page to open it in that theme, and `mode=light` or `mode=dark` to set its appearance. Without a choice, pages are light, even on a device set to dark. “Match my device” follows the device.

Set `CHROMIUM_PATH` to test with a browser that is already installed.

## Where things are

| Part | File |
| --- | --- |
| The product's name and its maker | `src/data/brand.ts` |
| Logo | `src/assets/octopus.svg`, and `public/favicon.svg` in the viewer, which has thicker arms to stay clear when small |
| Who makes it, at the foot of each page | `src/components/MadeBy.astro`, `src/assets/tealwolf.svg` |
| Themes: every color, in light and dark | `src/data/palettes.ts` |
| Type, space, line and motion tokens | `src/styles/tokens.css` |
| Layout and component styles | `src/styles/base.css` |
| Styles for the parts added on December 23, 2026 | `src/styles/additions.css`, which the viewer does not import yet |
| Components | `src/components/` |
| Rules for turning metadata into words | `src/data/words.ts` |
| Joins, trails and shared things | `src/data/graph.ts` |
| Which picture a dataset leads with, and its map | `src/data/map.ts`, `src/components/DatasetPage.astro` |
| Which publisher colors are accepted | `src/data/theme.ts` |
| Questions, their answers and their SQL | `src/data/ask.ts` |
| Joining tables in SQL | `src/data/tables.ts`, `src/components/JoinUp.tsx` |
| What a column's codes mean | `src/data/codes.ts`, `src/components/ColumnCodes.tsx` |
| Which columns a wide table opens with, and choosing others | `src/data/opening.ts`, `src/components/ColumnChooser.tsx` |
| Looking up one value | `src/data/lookup.ts`, `src/components/FindLine.tsx` |
| What is missing, and how full each column is | `src/data/gaps.ts`, `src/components/Short.astro` |
| A publisher's written guide | `src/data/guide.ts`, `src/components/HowTo.astro` |
| Every state, by screen | `src/data/states.ts`, `src/components/Outcome.astro` |
| Lists inside a row, and tables wider than a phone | `src/components/Nested.tsx`, `src/components/SideScroll.tsx` |
| Comparing two layouts of a dataset | `src/data/changes.ts` |
| Python, R, SQL, AI assistant and citation text | `src/data/use.ts` |
| Who made the values | `src/data/made.ts`, `src/components/Made.astro`, `src/pages/made.astro` |
| Facts copied from the live catalogs | `src/data/live.json`, `src/data/live.ts` |
| How the whole design fits together | `src/pages/whole.astro` |
| The invitation to publishers and its steps | `src/data/join.ts`, `src/components/Invite.astro`, `src/components/AddData.astro` |
| Screens | `src/pages/` |

## Rules that matter most

1. Lead every dataset with one large picture. Use the first that the data allows: rows over time, rows in order of size, how many rows are of each kind, its place on the map, how its column names begin, or what one row holds. With none of those, say what is missing. Never make up an example.
2. One color draws the data and the links. A second appears only against it, and position always says the same thing.
3. Lines carry meaning. Thin divides, medium begins, thick connects, dotted stops.
4. “No matches” appears only when every catalog answered. Otherwise the page says it could not finish, names who was silent and offers to ask again.
5. Draw only links that a publisher has stated. Say when nobody has measured how many rows match. A line runs from one named thing to another and stops there. “3 more” gets a line only when a single dataset leads to all of them.
6. Warn only when it could change someone's decision.
7. There is no tools menu. Each tool sits where its question comes up, and a dataset's bar lists only the places that dataset has.
8. Answer first, method under it. The SQL shown must be the SQL that gives the answer.
9. Edited SQL belongs to the person who edited it. Adding a table writes the join only while the SQL is untouched; otherwise the line is offered to copy. Taking a table out follows the same rule, and the page says so when the SQL still reads that table.
10. A state's line comes from what happened. “Try again” appears only when trying again could help.
11. Open on a worked example, never an empty box, and keep the question in the address.
12. Searching rows says which rows were not searched. It finds rows and never ranks or sums them up.
13. Past 60 columns, a table opens with 40: what each row is called, then dates, amounts, other words, and codes last. Inside each group the publisher's order stays. When the amounts are years and don't all fit, the newest open. “Choose columns” sits above the table, beside the column count.

14. Say who made the values in one sentence near the title, and beside each search result. Only a computer model gets the caution mark. When the publisher hasn't said, the dataset page says so and search leaves it out. Never show level names, and never guess.
15. In search, records of how other data was collected or matched wait below the results, under one line that counts them. They stay in the results when a title has every word typed, or when there is nothing else. Data that only feeds other data is never tucked away.
16. “Used to build this dataset” needs a build record that names the dataset. A list of sources that belongs to a whole group says that, and its lines on the map are dotted. A saved question that returns the dataset is not a build record.
17. The front page leads with rows from a dataset only when its publisher said what a row is, someone other than a computer model is stated to have made the values, it holds a date and an amount, it isn't a record of how other data was collected, and its rows open. With none like that, the page has no picture. The public site picks from its own short list first (`homeLeads` in `deployments/spicygov.ts`), read newest first, so every visit opens on the same picture. Add to that list only after opening the rows on live data.

`made.html` shows rules 14 to 17 together. They were agreed on December 23, 2026

## Data in the guide

Pages are built from the catalog captures in `fixtures/applications`: `spicy-regs` (its 223 current definitions), `congress-authored` and `hard-cases`. A build note at the end of a title, such as “native output definition”, is dropped from display. A table name standing in for a title is shown in words, with the exact name beside the columns.

The row data is Senate votes, and on `table-amounts.html` all 237 federal receipts from `examples/hard-cases/rows/budget.json`. `src/data/votes.json` holds 132 U.S. Senate votes, numbers 209 to 340 of 2026, read from the vote menu on senate.gov on December 22, 2026. The vote titles are shortened. The catalog fixtures hold no real rows, so this is a labelled sample and not a reader.

`src/data/positions.json` holds how each senator voted in four of them (307, 315, 317 and 340), read from senate.gov's file for each roll call on the same day. A unit test loads both files into DuckDB and checks every answer on the Ask screen against its own SQL. `changes.html` compares two layouts that Spicy Regs keeps in its catalog, and `ask-saved.html` lists the queries that Congressional Tech publishes.

`sources-gaps.html` shows what this sample lacks: positions for 128 of its 132 votes, the year's earlier Senate votes, and House votes. The publisher records no gaps. `ask-guide.html` uses the one guide in the repository, from the made-up `watershed` fixture, and `parts.html` labels its made-up examples. Its code lists for bill actions, dockets and the regulatory agenda are the ones Spicy Regs copied from each source.

The two joins between Spicy Regs and Congressional Tech follow the `bill-id` and `bioguide-id` identifiers listed in `deploy/spicygov/federation.json`.

`src/data/live.json` holds facts copied from the six public catalogs on December 23, 2026: 29 datasets, their stated links to Congressional bills, and each catalog's size. The older captures in `fixtures/` mostly don't say who made the values. These copies feed `dataset-model.html`, `connections-model.html`, `search-made.html` and `search-supporting.html`. Each search page holds every dataset that matches its one search, so typing anything else opens the main search page.

## Not proven yet

- The guide's table page still draws its filters above the rows. The viewer's Rows page has them in the headings, an idea from the first round's “Live table” direction. Change the guide once that is agreed.
- No newcomer has been timed on the two-minute test.
- No blind comparison with Hugging Face Datasets, Our World in Data or Kaggle has been run.
- Accessibility was checked by axe and by browser tests. No screen reader was used.
- Changed SQL, on one table or two, does not run in the guide, and downloading a whole dataset is not connected. Copying code, the AI text and the citation works, and so does downloading an answer's rows.
- Table filters, and the route between two datasets on Connections, are not kept in the address.
- Docket numbers, FCC filings and asking an older version have no working example. The guide holds no such rows.
- The viewer's own theme file still takes ten colors. Moving it to one color is separate work.
