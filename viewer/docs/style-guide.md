# DDK style guide

How DDK looks and behaves, and why. Use it when you design, build or review a page.

| Question | Where the answer is |
| --- | --- |
| How should this look and behave? | This page |
| What should it say? | The [content guide](content-guide.md) |
| Where does it belong, and what goes in its address? | The [information architecture standard](../../docs/standards/information-architecture.md) |
| What exactly does the site do today, and up to what size? | The [viewer design](design.md) |
| What does it look like when it is drawn? | The [guide app](#the-guide-app) |

Each rule has one home. When you change a rule, change it there and link to it from anywhere else.

## What we are making

DDK is a data warehouse viewer that works with any AI assistant. Someone opens a table, makes sense of it, and sees which other tables it connects to. They can do that alone or with their own assistant. It is not a dashboard, a search engine for government records or a site about one bill or person.

It has to be bulletproof, useful, easy to use and impressive. It should feel clear, assured and editorial.

Before you add anything, ask what a visitor can now do that they couldn't before. If there is no answer, leave it out.

## Rules

A rule marked **Decided** was asked for or chosen by the product's owner in December 2026. Don't change one without asking. Its first sentence is the decision, and anything after that is our working detail. The rest are working rules that keep the decided ones true. Change one when you have a better answer, and say why in the pull request.

### Every page

| ID | Rule |
| --- | --- |
| U1 | **Decided.** Show real data on the first screen. Never make up an example to fill a gap. |
| U2 | **Decided.** Give each page one focus and one main action. If the usual action can't work, such as browsing an empty table, lead to something that can. |
| U3 | **Decided.** Put plain words first. Internal labels and raw IDs never lead. Exact names, file fingerprints and check reports sit one step deeper. That holds for citations, notes and the address people copy, too. |
| U4 | **Decided.** Keep where the data came from one press away. |
| U5 | **Decided.** Warn only when it could change someone's decision, beside the thing it is about. |
| U6 | **Decided.** Leave out decoration that explains nothing: tag clutter, card grids and the look of an admin template. A tag must do something, such as filter by publisher. |
| U7 | Put each tool where its question comes up. There is no tools menu, and a dataset's bar lists only the pages that dataset has. |
| U8 | Open on a worked example, never an empty box. Keep what the reader is looking at in the address. |
| U47 | **Decided.** Before anything goes on a page, ask what a person wants to see there and what it lets them do. Open with what the data is, then what one row is, then how much there is. |
| U48 | Fold away sentences a publisher wrote for computers, such as ones about stored names, fingerprints or checks on files, under a line that counts them. Never rewrite or drop one, and give assistants all of them. A sentence that tells someone what not to do, what to check first or what is missing stays in view, whatever stored names it holds (U5). `src/lib/screens/plainly.ts` decides. |
| U49 | Say the usual once or not at all, and the exception where it matters. Facts a publisher left blank share one sentence. A section with nothing in it is not a section. |
| U9 | **Decided.** Draw every page, control and state here before it is built, as part of the whole design. |

### Look

| ID | Rule |
| --- | --- |
| U10 | **Decided.** Use the Front page design: one large picture, a serif title and a calm page. A table page borrows from the table-driven design (U20), not its look. |
| U11 | **Decided.** Pages open light, in the Grove theme. A site can start from another theme, and a reader can choose dark or their device's setting. |
| U12 | **Decided.** The name is DDK Data Warehouse, beside the octopus, with nothing under it. TealWolf Consulting is credited at the foot with its own logo, unchanged. |
| U13 | One color draws the data and the links. A second appears only against it. Position or length always says the same thing, so nobody has to tell colors apart. |
| U14 | Lines carry meaning. Thin divides, medium begins, thick connects, dotted stops. |
| U15 | Move something only to show what changed. Nothing moves on arrival or on scroll, or for people who ask for less motion. |

### Front page

| ID | Rule |
| --- | --- |
| U16 | **Decided.** Lead with opening a table and seeing how it connects. Search and the reader's own AI assistant come first. Then comes how the data connects, shown by one question that takes several tables when the site has them, and drawn for one real table, with how the reader's own AI assistant uses the same links to find real rows, because that is the main value. Then come tables to open and things people know. One table opened on its rows comes after them and is called an example. How the site is built is a reason for publishers to join, so it stays in the invitation and on Add your data. |
| U17 | **Decided.** Name the publishers under the search box and the AI button, as tags that open the search on their tables. |
| U18 | Show a table as the example only when its publisher said what a row is, someone other than a computer model made the values, it holds a date and an amount, it isn't a record of how other data was collected, and its rows open. The public site takes its first choice from the published list (`picks.openingCharts` in `deploy/spicygov/federation.json`, see the [federation guide](../../docs/federation.md#choose-what-a-site-shows-first)), newest first, so every visit shows the same picture. Open the rows on live data before you add to that list. With nothing fit to show, leave the example out. |

### Tables and values

About is for understanding a table. Rows is for working with it. The same value can look different on each.

| | About | Rows |
| --- | --- | --- |
| Numbers | **Decided.** Two decimals. More only where two would mislead, and every digit where the number is a name | As published |
| IDs that lead to another table | **Decided.** On About, that table's name, with the ID beneath | As published. The heading names the table they lead to |
| Long codes that only a computer uses | **Decided.** Out of the way | **Decided.** Out of the way until one press shows them |
| JSON | **Decided.** Said in words | As published, and laid out when a row is opened |

Answers on Ask follow About for numbers and JSON, which is a working choice. Downloads, links, filters and text for assistants always carry the exact value.

| ID | Rule |
| --- | --- |
| U19 | Lead a dataset with one large picture. Use the first its data allows: rows over time, rows by size, rows of each kind, its place on the map, how its column names begin, or what one row holds. With none, say what is missing. |
| U20 | **Decided.** On Rows, small charts in the column headings show each column and filter the rows, on phones too. Where a chart would say nothing, the heading says a few words instead. The rows start as high on the page as they can. |
| U21 | **Decided.** Pressing a heading sorts by it. A sort covers every matching row, never only the ones on screen. If it can't, say so and leave the rows as they were. |
| U22 | **Decided.** "Choose columns" sits above the table, and a wide table opens with dates and amounts before codes. The viewer design has the [full order](design.md#what-the-pages-promise). |
| U23 | Open with the newest rows first where that is quick, and always say which order the rows are in. |
| U24 | A chart or count says what it covers: the rows opened here, or the whole table. |
| U25 | Put tables and columns people read before linking tables, IDs and columns that only trace a file. Decide from the values and what the publisher states, not from how a column's name looks, when you hide a code or name an ID. A docket, bill or case number is something people quote, so it always shows. |

### Connections

| ID | Rule |
| --- | --- |
| U26 | **Decided.** Show how things connect on the dataset's own page, not only on Connections. |
| U27 | Draw only links a publisher has stated. Say when nobody has measured how many rows match. A line runs from one named thing to another and stops there. "3 more" gets a line only when a single dataset leads to all of them. |
| U28 | **Decided.** Fold away tables whose rows only say that one thing goes with another, and show what they link inside Connections. The publisher marks them, as the [data standard](../../docs/standards/data.md) says. Never guess from a name. |
| U29 | List a shared thing once, by its everyday name, such as "State". Never borrow a line from one of the tables that use it. |
| U30 | "Used to build this dataset" needs a build record that names the dataset. A list of sources that belongs to a whole group says that, and its lines are dotted. A saved question that returns the dataset is not a build record. |

### Finding and asking

| ID | Rule |
| --- | --- |
| U31 | **Decided.** Everyday words find the right table. "Housing" must not bring up the House. |
| U32 | Searching rows says which rows were not searched. It finds rows and never ranks or sums them up. |
| U33 | In search, records of how other data was collected or matched wait below the results, under one line that counts them. They stay in the results when a title has every word typed, or when there is nothing else. Data that only feeds other data is never tucked away. |
| U34 | Put the answer first and the method under it. The SQL shown must be the SQL that gives the answer. |
| U35 | Edited SQL belongs to the person who edited it. Adding a table writes the join only while the SQL is untouched. Otherwise the line is offered to copy. Taking a table out follows the same rule, and the page says so when the SQL still reads that table. |
| U36 | **Decided.** "Explore with AI" is on every page. One press copies a prompt about what is on screen. It names no assistant, shows what was copied, and sends nothing itself. |
| U37 | Give an assistant the same facts as the page, and an address that opens the same row or answer for a person. |

### Trust, waiting and failure

| ID | Rule |
| --- | --- |
| U38 | **Decided.** "No matches" must never look like "we couldn't finish looking". It appears only when every catalog answered. Otherwise name who was silent and offer to ask again. |
| U39 | A state's line comes from what happened. "Try again" appears only when trying again could help. |
| U40 | Say who made the values in one sentence near the title. Beside a search result, say it only when they are not the original source's own. Only a computer model gets the caution mark. When the publisher hasn't said, the dataset page says so and search leaves it out. Never show level names, and never guess. |
| U41 | Show the page before the slow part, and keep what already arrived when a later part fails. |

### For every reader and device

| ID | Rule |
| --- | --- |
| U42 | **Decided.** Meet WCAG 2.2 AA, and stay fast on an ordinary phone. |
| U43 | Everything works by keyboard, with a visible focus. When a pressed button goes away, focus moves to what changed. |
| U44 | Controls are 44 px high (`--touch`). Bars in a heading chart may be narrower, so that a chart fits a phone, but never under 24 px in either direction. |
| U45 | The page never scrolls sideways. A table wider than its page scrolls inside itself, keeps its first column in place and says which columns are in view. |
| U46 | A drawing always has the same facts as text or a list. |

## Check a page before it ships

1. Can a newcomer say what it is and what to do next, from the first screen alone?
2. Is there one main action, and does it work for this dataset?
3. Is anything there that explains nothing, or that only a programmer would understand?
4. What does it show with no description, a very long title, 700 columns, no rows, and a publisher that doesn't answer?
5. Does it hold up on a phone, in dark, and with only a keyboard?
6. Has it been tried on live rows? Sample data has hidden real faults.
7. Do the words follow the [content guide](content-guide.md)?

The [page inventory](page-inventory.md) holds the last check of every page.

## Still open

- **The front page headline,** the first six tables and the limits on sorting and lookup are working choices.
- **Names in place of IDs** need a stated link and a name column. On December 24, 2026, 234 of 560 tables showed them.
- **"Works with any AI"** has been tried only with Claude.

## The guide app

`style-guide/` is a small Astro and React app. It holds the tokens, components, states and publisher theming, and it proves them on nine working screens: home, search, dataset, table, ask, follow, connections, changes and sources. `whole.html` shows how they fit together and where each tool of the old viewer went. `states.html` lists the ways a page can end and the words for each one, `parts.html` holds the smaller parts, and `made.html` shows U18, U30, U33 and U40 together. The viewer imports the guide's stylesheets, palettes and some of its components, so a change to those changes the site.

```sh
cd viewer
npm run guide:dev     # http://127.0.0.1:4330
npm run guide:build   # static files in work/style-guide
npm run guide:test    # accessibility, reflow and behaviour, against the build
```

A site starts from one of four themes: Grove (the default), Plum, Harbor or Newsprint. The first in `palettes.ts` is the default. The guide ships all four and adds a switch in the footer; a real site ships one. Add `?theme=harbor` to any page to open it in that theme, and `mode=light` or `mode=dark` to set its appearance. Without a choice, pages are light, even on a device set to dark. “Match my device” follows the device.

Set `CHROMIUM_PATH` to test with a browser that is already installed.

### Where things are

| Part | File |
| --- | --- |
| The product's name and its maker | `src/data/brand.ts` |
| Logo | `src/assets/octopus.svg`, and `public/favicon.svg` in the viewer, which has thicker arms to stay clear when small |
| Who makes it, at the foot of each page | `src/components/MadeBy.astro`, `src/assets/tealwolf.svg` |
| Themes: every color, in light and dark | `src/data/palettes.ts` |
| Type, space, line and motion tokens | `src/styles/tokens.css` |
| Layout and component styles | `src/styles/base.css` |
| Styles for the parts added on December 23, 2026 | `src/styles/additions.css` |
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
| The page for first-time visitors, its steps and its worked example | `src/data/start.ts`, `src/components/HowItWorks.astro` |
| The invitation to publishers and its steps | `src/data/join.ts`, `src/components/Invite.astro`, `src/components/AddData.astro` |
| Screens | `src/pages/` |

### Data in the guide

Pages are built from the catalog captures in `fixtures/applications`: `spicy-regs` (its 223 current definitions), `congress-authored` and `hard-cases`. A build note at the end of a title, such as “native output definition”, is dropped from display. A table name standing in for a title is shown in words, with the exact name beside the columns.

The row data is Senate votes, and on `table-amounts.html` all 237 federal receipts from `examples/hard-cases/rows/budget.json`. `src/data/votes.json` holds 132 U.S. Senate votes, numbers 209 to 340 of 2026, read from the vote menu on senate.gov on December 22, 2026. The vote titles are shortened. The catalog fixtures hold no real rows, so this is a labelled sample and not a reader.

`src/data/positions.json` holds how each senator voted in four of them (307, 315, 317 and 340), read from senate.gov's file for each roll call on the same day. A unit test loads both files into DuckDB and checks every answer on the Ask screen against its own SQL. `changes.html` compares two layouts that Spicy Regs keeps in its catalog, and `ask-saved.html` lists the queries that Congressional Tech publishes.

`sources-gaps.html` shows what this sample lacks: positions for 128 of its 132 votes, the year's earlier Senate votes, and House votes. The publisher records no gaps. `ask-guide.html` uses the one guide in the repository, from the made-up `watershed` fixture, and `parts.html` labels its made-up examples. Its code lists for bill actions, dockets and the regulatory agenda are the ones Spicy Regs copied from each source.

The two joins between Spicy Regs and Congressional Tech follow the `bill-id` and `bioguide-id` identifiers listed in `deploy/spicygov/federation.json`.

`src/data/live.json` holds facts copied from the six public catalogs on December 23, 2026: 29 datasets, their stated links to Congressional bills, and each catalog's size. The older captures in `fixtures/` mostly don't say who made the values. These copies feed `dataset-model.html`, `connections-model.html`, `search-made.html` and `search-supporting.html`. Each search page holds every dataset that matches its one search, so typing anything else opens the main search page.

### Not proven yet

- On Rows, the viewer sorts by a heading and lets people choose columns. The guide's table page draws the charts in the headings but does neither. `table-amounts.html` and `table-wide.html` show choosing columns, without charts.
- No newcomer has been timed on the two-minute test.
- No blind comparison with Hugging Face Datasets, Our World in Data or Kaggle has been run.
- Accessibility was checked by axe and by browser tests. No screen reader was used.
- Changed SQL, on one table or two, does not run in the guide, and downloading a whole dataset is not connected. Copying code, the AI text and the citation works, and so does downloading an answer's rows.
- Table filters, and the route between two datasets on Connections, are not kept in the address.
- Docket numbers, FCC filings and asking an older version have no working example. The guide holds no such rows.
- The viewer's own theme file still takes ten colors. Moving it to one color is separate work.
