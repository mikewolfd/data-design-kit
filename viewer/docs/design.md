# DDK viewer: tasks and information architecture

The viewer helps a reader decide whether an exact dataset is useful for a task, inspect its records when a supported reader exists, and carry its identity and limitations into the next step. These are task hypotheses, not findings from user research. Acceptance uses independent fixtures and task-based browser checks; research with actual users remains future work.

The viewer has nine pages for reading data (front page, search, dataset, table, ask, follow, connections, changes, sources) and one for people who have data to add (`/add-data`). They follow the [style guide](style-guide.md): one focus and one main action each, plain words first, and exact names one step deeper. Together they cover the tasks below. Motion is limited to short focus/hover feedback and progress indication; reduced-motion preferences remove it.

| Reader task | Working surface | Evidence retained |
| --- | --- | --- |
| Find data for a purpose | The front page and `/find` | Admitted catalog identity, definition revision, disclosed scope |
| Understand meaning and coverage | `/dataset`, with its columns | Original paths, native types, root descriptions, identities, source scope |
| Inspect exact records | `/table`, with one row opened beside the others | Exact reference, source occurrence, filter, page cursor, typed values |
| Follow a connection | `/connections` between datasets, `/follow` between rows | Ordered keys, list traversal, null policy, release scope, actual versus contextual inputs |
| Assess suitability | `/sources`, and cautions on `/dataset` | Required check outcomes, evidence level, version/rule/evaluator, unknown and not_run |
| Understand a change | `/changes` | Exact base/candidate, metadata, requalification and computation distinguished |
| Inspect work and selection | `/sources` | Owner operation references, input coverage, observed outcome and publisher selections |
| Add my own data | `/add-data`, from the foot of the front page | Nothing is collected here. The request is a public GitHub issue |
| Share or export | The address of any page, and downloads on `/table`, `/ask` and `/dataset` | Catalog digest, version/representation, query/filter context, explicit sample scope |

## What the pages promise

- **The picture follows the data.** Readable rows are drawn by date, by size or by kind, or simply listed. Without rows, the page draws the dataset's links, then its column names, then says plainly that nothing is known. Example rows are labelled and never stand in for real ones.
- **The page opens before the slow parts.** The front page, dataset and connections pages send their heading first. The server waits up to 1.2 seconds for rows; after that the browser asks for them.
- **"No match" means every catalog answered.** If one did not, the page says it could not finish, names the catalog and offers another try. The front page, map and connections say the same when a catalog is missing.
- **An opened row reads as words.** Lists of like groups become small tables and dates read as they do in the table, with the publisher's exact text beneath. "Show as JSON" gives the exact nested value, and bytes are counted and can be downloaded.
- **About reads easily, and Rows stays raw.** `/dataset` and answers round numbers to two decimals and say what JSON holds in words, also when the publisher keeps it as text. A number under 0.1 keeps three digits, so it never reads as zero. A column gets more decimals where two would make most of its values look the same, coordinates get five, and numbers that name something, such as a section, keep every digit. `/table` shows values as published. Downloads, links, filters and `/api/ai` always carry the exact value.
- **Long made codes stay out of the way.** A column that holds only digests, UUIDs or the like is left out of the first view, and the page names it. The values decide, not the column's name, so docket, bill and case numbers always show. On `/table` one press shows these columns, and an opened row keeps them below its other values.
- **A table wider than its page says so.** It names the columns in view, keeps the first one in place, and never breaks a number across lines to make it fit.
- **An ID says what it stands for.** On a dataset's own page, where the publisher links a column to another table's key, the rows show the name that table gives, link to its record, and keep the ID beneath. The rows appear first and the names follow. IDs stay as they are where the other table has no name column, holds more than a million rows without a key index, or has no such row, and the page says when a table was too large or a look failed. `/table` shows the publisher's values as they are.
- **Linking tables sit in the connections.** A publisher marks a table whose rows only say that one thing goes with another with the tag `kind:linking`. `/find` and the front page leave marked tables out of their counts and lists, and `/find` folds them under one line. One asked for by name is listed as usual. The Connections page of each dataset a marked table joins shows its first rows with names on both sides. Its own page opens on what it joins, with no chart or map. Assistants still get every marked table in full, with what it joins. Without the tag, nothing changes: a name or a layer never decides it.
- **A wide table opens on what matters.** Up to 40 columns show: the row's name, then dates, outcomes such as how someone voted, amounts, other words, positions in a list, long text, codes, and last the dates of handling that only a computer needs. Above eight amounts, up to two words that place the row, such as its state, go before them. When the amounts are years and don't all fit, the newest do. For a table of more than 60 columns the page first reads 25 rows to choose, and opens with the first columns in the file if that fails. "Choose columns" sits above the table, beside the number of columns showing.
- **The newest rows come first, where that is cheap.** A table of up to 100,000 rows and 20 MB in at most eight files opens sorted by the date something happened, and names that date. The reader finds the page from the date column alone, then reads the other columns for that page. Larger tables, tables without such a date, and tables whose newest date is a stand-in such as 9999-12-31 keep their own order, and the page says so. A link to a row by its place carries the date it was sorted by. The size decides, not the time a sort takes, so a link shows the same rows on every visit. The plain rows are asked for at the same moment and show only if the sort fails or takes more than eight seconds; a button then offers the newest first. A date about the file, such as when it was dumped or observed, is never used, and neither is one that is the same in every row seen.
- **Long documents don't hold up the rest.** A reader that finds a page too large to send says how much each column takes, and where the file shows that beforehand it says so without reading the values. The page then asks once more without the largest columns, and names them.
- **No picture of an arbitrary page.** A chart or a count by kind is drawn from the newest rows or from a whole table. The first 100 rows of a larger file are only listed.
- **The main button leads somewhere useful.** When the rows are empty or did not open, the dataset page leads to the columns instead.
- **Counts say what was counted.** Filters count only the rows already opened. Where the reader supports it, one button asks the whole table.
- **An answer from an assistant leads to its row.** `/api/ai` and the MCP tools give each row the address of the page that shows it: `/table` with `row=` and the values that name the row. One match opens in full. More than one are listed. An answer from SQL gets the address of `/ask` with the same SQL, which waits until the reader runs it.
- **A question opens on an answer.** `/ask` takes a question in the reader's own words and lists the ready-made questions and tables that share them. It never makes up an answer: the site has no AI model, so it also copies a prompt that ends with the question for the reader's own assistant. Below that it lists the questions a publisher wrote. Where the catalog takes SQL, it adds three plain ones that work for any table. The SQL shown is the SQL that ran. Where the server can't run it, the reader's browser does, once they ask for the answer, because that takes a large download. SQL that arrives in a link waits until the reader runs it. A reader can add other tables from the same catalog to their SQL, and the ones the publisher says join come first. An answer from before a change says so. What a publisher wrote about a question sits below the answer.
- **Looking up a value asks the whole table.** `/table` says when nothing matches, when the look did not finish and when the catalog can't look values up. Those three are never merged.
- **Known gaps and blank cells stay apart.** `/sources` lists what the catalog records as missing, then how often each measured column is filled in. A column nobody measured says so. Only a gap that could change a decision also appears on `/dataset`.
- **Codes come with their meanings.** Where the publisher lists what the values of a column stand for, `/dataset` shows the list with the column, and finding a column searches the meanings too. It says where the list comes from, whether it was compared with the data, and which values turned up without being in it.
- **Any AI assistant can be brought along.** "Explore with AI" is in the menu of every page. One press copies a prompt about the dataset on screen, or about the whole site elsewhere, and shows what was copied. It names no assistant. One with an MCP connection uses `/api/mcp`; one that can only open links reads `/api/ai`, the same facts as plain text with links to follow, and a search that looks inside the rows of every catalog, as `/find` does for people; one that can do neither is told to say so and use the description in the prompt. The site sends nothing to an assistant itself.
- **Values that tie have no winner,** and a count that stopped early says so.
- **A trail of rows is the address.** `/follow` keeps each row by its stated key, or by up to four short values when no key is stated, and says when those match more than one row. It follows only connections that a catalog states.
- **A comparison says what it did not compare.** `/changes` compares columns where both sides list them, and otherwise only what the publisher recorded. It never compares rows.
- **Row search stays apart from dataset search.** A search service that fails, or a catalog without one, is named; its rows are never counted as empty.
- **A link to another copy of the catalog** shows the current copy with a warning. A version that is no longer listed is named as missing, never swapped silently.

`src/lib/screens/` turns catalog facts into plain values, `src/server/screens.ts` opens catalogs within a time limit, and `src/components/screens/` draws the pages.

## What the old viewer did that these pages do not

An older viewer lived at `/workbench`, `/datamap` and `/ontology` until December 2026. Its addresses lead to the pages above. A few of its smaller tools have no place here:

- Record search has no choice of order, no switch between all words and any word, and no docket or bill filter.
- `/follow` takes one step at a time. It no longer suggests routes of several steps, and `GET /api/record-graph`, which only that tool used, is gone.
- Publisher row actions, plain-text reading fields and prepared value counts are still checked when a catalog loads, but no page draws them. MCP clients can follow links with `catalog_row_action`.
- Nobody can open a captured source file from a page. `POST /api/evidence` still returns it.
- The list of a publisher's datasets and tools that need updating after a change is not drawn. `GET /api/impact` still returns it.
- The descriptions Congress gives of seven upstream tables, with their limits, are still read but not drawn. Those tables are not in the catalog.
- Some recorded facts are not drawn: whether a column can be blank, its limits, its example values and its storage type; the model or method column of a derived dataset; the date a version was retrieved; service levels; and, on a link, how blank keys are treated, why a key may stay unmatched and what an outside target leaves out. `GET /api/catalogs/:id` returns them all.
- The recorded processing checks and the exact comparison of an answer with its request had panels of their own. Neither is drawn now.

## System boundary

Standard DDK catalog, report, lock, and companion inventories go into a server-side allowlisted source adapter. It checks the pinned control bytes, preserves the admitted facts, and returns them to the pages. Reader and query adapters are injected at the application composition root. A demonstration adapter performs only supported operations over small independently authored fixtures. Real application catalogs have discovery only until their owner supplies a qualified reader.

The viewer does not resolve authority by filename, timestamp, record count, or a digest alone. Publisher selection comes from explicit selection records. An explicit historical version may be inspected without asserting it is selected. Same-release recipes require complete exact membership. Contextual relationships never become query inputs.

The standard source remains the fact owner. There is no app metadata registry, no source-definition regeneration, no copied native runtime, no scheduler, and no selection mutation. Admitted incomplete evidence remains inspectable. Definition-check success, data access, data qualification, native acceptance, and publication remain separate facts.

## State and accessibility

Catalog, dataset, page and explicit version live in the address. Bound data requests carry the catalog digest and exact representation. Switching context aborts pending work; late responses cannot replace a newer selection. Errors preserve the chosen task and parameters, with explicit retry. The front page, dataset page and table page each read one page of at most 100 rows when opened. The browser keeps only the light or dark choice. No full-dataset export or automatic external fetching occurs.

Semantic headings, landmarks, tables, labels, native buttons/selects, a skip link, visible focus, polite status announcements, a wrapping mobile layout, and reduced motion support form the baseline. The layout keeps the keyboard's place on every page: when a button goes away as it is pressed, `src/lib/screens/place.ts` moves to the new heading, the first new line or the part that changed. A screen that opens another address calls `visit` from that file and names the tab with `useTitle`; the server takes the same words from `src/lib/screens/titles.ts`. Large/nested values expand on request. Null, missing, empty text, and empty lists have separate labels. Unknown types are displayed faithfully rather than coerced.

## Source-grounded decisions

SpicyGov's discovery, exact-version readers, provenance details, and explicit unavailable links supply useful task precedent. Its domain registries and legacy publication readers are not shared viewer dependencies. The two replacement readers show why release membership, field/list identities, public disclosures, and recipe input scopes matter.

The original bounded Commerce reader qualification remains DDK 0.1.0-dev.4, source `fb70ab825243235b4ecf77c5ebb8c636d0d06e2d`, wheel SHA-256 `7c4c6bb481316c95e13c5518089f90c71664ca7387c09eb1ae0f94219fe267b8`, with the separately pinned dev2 native executable. The later Commerce and SpicyRegs metadata captures use their recorded dev5 catalog builders. A metadata refresh or newer shared checkout does not expand the reader's native qualification. Exact current and historical identities are linked from the local handoff.

Official APIs checked on 2026-11-06: [Astro React integration](https://docs.astro.build/en/guides/integrations-guide/react/), [Astro Node adapter](https://docs.astro.build/en/guides/integrations-guide/node/), [server endpoints](https://docs.astro.build/en/guides/endpoints/), [React effect cleanup](https://react.dev/reference/react/useEffect), and [WAI tab keyboard behavior](https://www.w3.org/WAI/ARIA/apg/patterns/tabs/). Astro 7.4.7 and a project-local Node 22.23.4 are pinned. The project-local runtime allows patched dependencies without changing host tools.
