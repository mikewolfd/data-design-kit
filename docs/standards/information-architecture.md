# Information architecture standard

How DDK organizes publishers, datasets, tables, columns and sources, and how it shows the ways they connect. It is for anyone who adds a page, a link or a new kind of thing to the viewer, or who decides how a catalog is divided.

The [specification](../specification.md) defines the records. The [viewer design](../../viewer/docs/design.md) describes the viewer as built. The [style guide](../../viewer/docs/style-guide.md) owns how a page looks and behaves, and lists its states. The [content guide](../../viewer/docs/content-guide.md) owns the words. The [data standard](data.md) says what a catalog must record.

**Must** is required. **Should** is the default; say why in the pull request when you do otherwise. Rules marked **new** start with this page.

## What DDK covers

DDK is where people open any table in the warehouse and see how it connects to others. It answers questions about data: what exists, what a row means, where it came from, what it connects to and whether it can be trusted. It stops there. A page about one bill, one person or one agency belongs to spicydashboard, which also owns analytics, insights and ranked search across records. DDK search may look inside rows to show which data mentions something. It says which rows it did not search, and it never ranks or sums up what it finds. DDK may link to spicydashboard when the operator supplies an address.

## The things and where they sit

Each thing has one parent and one home. Everything else links to that home.

| Thing | Belongs to | What it is | Home |
| --- | --- | --- | --- |
| Catalog | The site | Everything one publisher describes together | `/find?catalog=` |
| Product | A catalog | Datasets published together for a purpose | No page of its own yet |
| Dataset | A catalog | One kind of row | `/dataset` |
| Version | A dataset | An exact, unchanging edition | `version` in the address, and `/changes` to compare two |
| File | A version | The bytes someone can read or download | `/sources` |
| Column | A dataset | One fact about each row | `/dataset`, in the columns section |
| Row | A version | One record | `/table`, and `/follow` for what it leads to |
| Connection | Two datasets | A stated reason their rows belong together | `/connections` |
| Shared thing | The vocabulary | What several datasets identify, such as a senator | `/connections` |
| Source | A dataset or version | Where the data was taken from | `/sources` |
| Check | A version | What was tested, and the result | `/sources` |

## Organizing a catalog

| ID | Rule |
| --- | --- |
| I1 | **New.** One catalog must have one responsible publisher. Do not make a catalog for a topic, a file format or a team's folder. |
| I2 | One dataset must hold one kind of row. If you need "or" to say what a row is, split it. |
| I3 | A new release of the same rows is a new version, not a new dataset. A yearly edition with its own columns or meaning is a separate dataset, linked to the others as a series. |
| I4 | **New.** Datasets meant for the public should be in a product. The viewer lists the rest as supporting data when the catalog has products. |
| I5 | Layers describe how finished the data is, not its subject. Do not use them as topics or menu items. |
| I6 | Use the publisher's own subjects and names. Do not add a second set of categories in the viewer. |
| I7 | Every fact must have one home. Other places link to it and do not copy it. |

## Pages

| ID | Rule |
| --- | --- |
| I8 | Each page must answer one question and offer one main action. |
| I9 | The dataset page is the center. Every other page about a dataset must link back to it, and shows a link only to pages that dataset has. |
| I10 | A dataset page must keep this order: what it is, one picture, cautions, what it covers and leaves out, connections, columns, how to use it. Cautions must come before the columns and the ways to use it. |
| I11 | Plain words come first. Exact names, fingerprints and formats go one step deeper, never missing. |
| I12 | The main menu links only to what a newcomer needs: find data, connections, and how the site works. On a phone the last one moves to the front page and the foot of every page, where there is room. The Explore with AI button sits beside those links, because it opens no page. |
| I13 | **New.** Add a page only for a thing in the table above or a question the current pages cannot answer. Otherwise add a section. |

| Page | The question it answers |
| --- | --- |
| `/` | What is here, and where do I start? |
| `/find` | Which dataset has what I need? |
| `/dataset` | What is this, and can I use it? |
| `/table` | What do the rows say? |
| `/connections` | What does this join to, and how sure is that? |
| `/ask` | What do the rows add up to, and which questions did the publisher write? |
| `/follow` | What does this one row lead to? |
| `/changes` | How does this differ from an earlier one? |
| `/sources` | Where did it come from, was it checked, and what is known to be missing? |
| `/how-it-works` | Is this for me, and how do I use it, with or without AI? |
| `/add-data` | How do I get my own data in here? |

## Addresses

| ID | Rule |
| --- | --- |
| I14 | What a reader is looking at must be in the address, so that a shared link opens the same thing. Use `catalog`, `dataset`, `version`, `resource`, `release` and `snapshot`, spelled the same on every page. A question (`q`, `with.…`, and `sql` with each added `table`), a value looked up in a table (`find`, with `is` for the whole value or `has` for part of it, and `as` where the rows hold another kind of value than the catalog says), the order of its rows (`sort`, `order`), words to open a long text at (`mark`) a followed row (`row`, `then`) and the kind of thing Connections starts from (`thing`) are in it too. |
| I15 | A link to a version that is gone must say so. Never show a different version silently. |
| I16 | A published address must keep working. When a page moves, redirect the old address and keep its choices. |

Within a site, `catalog/alias` names a dataset. Across sites, only its absolute identity does.

## Showing how things connect

There are several kinds of connection, and they promise different things. Name the kind every time.

| Kind | What it tells the reader | Recorded as |
| --- | --- | --- |
| Row to row | These columns match, so rows can be joined | A relationship |
| Shared thing | Both datasets identify the same kind of thing | A shared `concept` |
| Built from | This dataset was made using that one | Recorded productions |
| Its group's sources | A product offers this dataset and lists that one as an input. Nobody said it was used for this one | Product ports |
| Editions | These are the same series at different times | The series declared by the publisher |
| Across publishers | Rows match a dataset in another catalog | A relationship with an exact version pair, or a federation link |
| Source | The data was taken from here | A source record |

| ID | Rule |
| --- | --- |
| I17 | Draw a connection only when a catalog states it. Columns with the same name are not a connection. |
| I18 | A shared thing alone must not be drawn as rows that join. A possible join must be labelled as possible. |
| I19 | Show each row-to-row connection as a sentence first, then the columns, then how many rows match. If nobody measured the match, say so. |
| I20 | Start from one dataset and show what is one step away. Let the reader move the center. Never draw the whole catalog as one web of lines. |
| I21 | **New.** A connection must be reachable from both ends. If A links to B, B's page shows A. |
| I22 | Keep direction clear. "Built from" and "used by" are different questions. |
| I23 | Every drawing of connections must have the same facts as text or a list, for people who cannot see or use the drawing. |
| I24 | When a trail leaves what the catalog knows, show that it continues. "No stated connections" must not read as "nothing connects". |
| I25 | Mark a connection to another publisher, and name that publisher. |

## Finding things

| ID | Rule |
| --- | --- |
| I26 | Search must cover titles, what a row is, publisher names and column names. |
| I27 | "No match" may appear only when every catalog answered. Otherwise say the search could not finish, name the catalog that did not answer and offer another try. |
| I28 | Give each reason for an empty page its own words: no rows exist, none match, not public, not readable here, or failed to load. |
| I29 | A count must say what was counted: the rows on this page, or the whole table. |

## Adding a new kind of thing

Before adding one, write down its parent, its one home, its address, which connections it can have and what a reader sees when it is missing. If you cannot answer all five, it is probably a property of something that already exists.

## How this is checked

Browser tests in `viewer/tests/browser/screens.spec.ts` cover accessibility, page width and the empty and unfinished states on the eleven public pages. `viewer/tests/browser/information-architecture.spec.ts` covers rules I8 to I10, I12, I14, I17, I19, I23, I24, I26 and I29 on example data. `viewer/tests/browser/information-architecture-proposed.spec.ts` covers the proposed rule I21, and `viewer/tests/unit/pages.test.ts` fails when a page is added without being listed, for I13. `ddk check` and `ddk catalog` test declared relationships, as the [data standard](data.md#connections) lists. The rest needs a person to review it.

Nobody has yet watched a newcomer use these pages. Treat the page order and names as a well-reasoned guess until that happens.
