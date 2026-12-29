# DDK content guide

How to write about data so that anyone can follow it and a reporter can rely on it. Use it for dataset descriptions, page text, buttons, warnings and anything that introduces DDK.

The [style guide](style-guide.md) covers how pages look and behave. The [data standard](../../docs/standards/data.md) covers what a catalog must record.

## Write once, for two readers

Someone new to the subject asks: **What is this, and does it matter to me?**

A data journalist asks: **What can I say from this, and how could it make me wrong?**

Don't write a simple version and an expert version. Put the plain sentence first and the fact that makes it checkable right after it.

> **Roll-call votes in the U.S. House and Senate, with the count and the result.**
> One row is one vote. The Senate passed H.R. 11270 by 88 to 9 on December 18, 2026.

The first line needs no background. The second says what to count and gives a figure to check against the original record.

Simple words are not the same as vague ones. "Some votes may be missing" is simple and useless. "208 of the Senate's 340 votes in 2026 are missing from this sample" is just as easy to read, and a reporter can act on it.

## Describe a table in six answers

Answer them in this order. If you don't know one, say so and name who would. The examples use the Senate vote sample in the style guide.

| Answer | What to write | Example |
| --- | --- | --- |
| **1. What is it?** | The subject, in words people would search for. Leave out how the file was made. | House and Senate roll-call votes |
| **2. What is one row?** | One thing you could point to. Say when the same thing can appear twice. | One vote held in one chamber |
| **3. What does it cover?** | Dates, places and who is included. Then say whether that is all of them. | Senate votes 209 to 340 of 2026, with none skipped |
| **4. What can't it tell you?** | The question people will bring that it can't answer, and where to go instead. | How each member voted. That is in Member vote positions |
| **5. What could catch you out?** | The mistake, then how to avoid it. | Elections for Speaker have no yes or no count. Leave them out before you add up votes |
| **6. Who do you credit?** | Who recorded the facts, then who prepared this copy. | House Clerk and U.S. Senate, prepared by Spicy Regs |

Answer 3 matters most to a reporter. With a complete list you can write "88 senators". With an incomplete one you can only write "at least 88". If you don't know which it is, write "We don't know whether this list is complete."

The first and last dates don't settle it. "2010 to 2026" can still have a hole in 2017.

### Before and after

The "before" text is from the Spicy Regs catalog. Its publisher needs to confirm the new wording before using it.

| | Lobbying disclosure filings |
| --- | --- |
| **Before** | One row per federal lobbying-disclosure filing, ingested from the U.S. Senate Lobbying Disclosure Act (LDA) REST API (`lda.gov`, formerly `lda.senate.gov`) by `build_lobbying_filings`. Registrants file quarterly reports naming the clients they lobby for, the money involved, the issues raised, and the government entities… |
| **After** | What lobbyists reported to the Senate: their clients, the money involved, the issues, and the parts of government they lobbied. One row is one filing. |
| **Why** | The subject was hidden behind the software. "Reported" tells a reporter whose claim it is. |

| | Public comments |
| --- | --- |
| **Before** | …missing text or file URLs do not prove the publisher received no attachment. |
| **After** | A comment with no attachment listed here may still have had one. Check the original before you say it didn't. |
| **Why** | The warning now names the mistake and the way to avoid it. |

## Use the verb the source has earned

One wrong verb can turn a claim into a fact.

| Write | When |
| --- | --- |
| **recorded**, **counted** | An official body kept the record or did the count |
| **reported**, **said** | People or companies described themselves, as in a filing |
| **estimated** | Someone worked it out from a sample |
| **matched** | We or the publisher linked two records. Say how |
| **estimated or written by a model** | The catalog says a model made some or all of the values. Say "AI" only if the publisher does, and say whether a person checked them |

Two things happening together don't show that one caused the other. Write "Companies that commented also lobbied", not "Comments led to lobbying".

### Say who made the values

Put one of these sentences near the title, chosen from what the catalog records as the dataset's `origin`. The style guide's `made.html` draws it on each screen, and the viewer shows it.

| The catalog says | Write |
| --- | --- |
| `publisher` | The original source's own values |
| `third_party` | Values from another organization, not the original source |
| `rule` | Worked out from other data by fixed rules |
| `human` | Written or reviewed by a person |
| `model` | Some or all values come from a computer model, not the original source |
| The older `derived` | Worked out from other data. How isn't stated |
| Nothing | The publisher hasn't said who made these values |

If the dataset's `role` is `evidence`, add "This shows how other data was collected or matched." Don't show level names such as "original", "source" or "answers". A download log can sit in the "original" level, and a reader would take the word to mean the source document.

## Give the number, then its limit

- **Say what you counted.** "14 of the newest 132 votes", not "14 results".
- **Put a number on doubt.** "4 of 132 votes have names attached" beats "coverage is limited". If there is no number, say that.
- **Say what a blank means.** Zero, none, not recorded and not applicable are four different answers. "Blank on 68 rows. A vote on a nomination has no bill."
- **Name the unit.** Include the currency, the time zone and whether dollars are adjusted for inflation. If the publisher doesn't say, neither do we.
- **Use percentage points for a change between percentages.** From 40% to 50% is up 10 points, or up 25%.
- **Round to be read, never to be used.** Write "about 31,000 votes" in a sentence. A dataset's own page and answers round decimals to two places. Rows, downloads and anything someone copies keep the exact value. The style guide says [which page shows what](style-guide.md#tables-and-values).
- **Say what a count could be mistaken for.** "Comment records posted, not comments received." If the publisher doesn't explain a count, say that.
- **Use figures and full dates.** "4 columns", "December 18, 2026".

## Choose the everyday word

| Write | Not | Because |
| --- | --- | --- |
| row | record, observation, occurrence, entity | One name for one thing |
| what one row is | grain, row meaning | People can answer it |
| table | dataset, asset, resource | It is what people see and open. Keep "dataset" in addresses, in code, on Add your data and in text written for AI assistants, where it is the technical name |
| publisher | owner, provider | Whoever put the catalog out |
| original source | upstream, provenance | Whoever first recorded the fact |
| connects to, by bill | joins, carries, relationship | It says what is shared |
| version | snapshot, release, edition | Unless the publisher's own series is called editions |
| description, column list | metadata, schema | It says what you will see |
| this site | portal, viewer, platform | It is a website |
| not stated | none, N/A, unknown | Silence is not a no |
| linking table | junction table, bridge, crosswalk | Then say what it links: "Each row only says that one thing goes with another" |
| long codes | hashes, digests, UUIDs | It says why they are out of the way |
| your own AI assistant | our AI, the copilot | This site has no AI of its own. Name a brand only when a step works in that one alone. How it works names four as examples, because some readers don’t know what an assistant is |

Keep a specialist term when readers will meet it elsewhere, and explain it where it first appears. "Cloture motion, a vote to end debate." "Docket, the folder an agency opens for a new rule or other action." Exact column names, ID numbers and file fingerprints stay on the page, one step below the plain words.

## Write for the page

- **Headings say what you will find.** "What it leaves out", not "Limitations".
- **Buttons say what will happen.** "Download 132 rows", not "Export".
- **Say it once.** If a caution sits beside the number, don't repeat it at the bottom. If four facts are missing, one sentence can say so.
- **Keep a citation short enough to read.** Who, what, when it was published, where from and a short address. The link to one exact copy waits under "Exact names and fingerprints".
- **Warn only when it could change what someone does or writes.** Too many warnings hide the one that matters.
- **Say "we" for what this site did,** such as "We couldn't finish looking". Name the publisher for what they did.
- **Don't say "nobody" or "never" unless you checked everybody.** Write "No publisher here lists a link", not "Nobody has linked this".
- **Be calm.** No jokes, hype or blame, and no apology in place of an answer.

### Words for things people do here

| Where | Write | Because |
| --- | --- | --- |
| An ID that leads to a named thing | The name first, then the ID beneath | "S389" means nothing to most readers, but a reporter may need to quote it |
| A shared thing on Connections | Its everyday name alone: "State", "Bill" | A line borrowed from one table is wrong for all the others |
| Where a link leads | What the rows share, in words: "same bill" | Column names say how it is stored |
| The order of the rows | "Newest first, by vote date" | People assume an order when none is stated |
| Something too large to do | What to do instead: "Look up a value first, then sort the rows that match" | A limit alone is a dead end |
| A search with a near miss | "None has every word you typed. These have some of them" | A close match must not pass for an exact one |
| The AI button | "Explore with AI", then what it does: "Copies a message, called a prompt" | It opens nothing and sends nothing, so say what happens |

When something goes wrong, say what happened, what it means for the reader's question, and what to do next.

| What happened | Write |
| --- | --- |
| We looked everywhere and found none | No table matches "bridge inspections". We checked all 246. Try fewer words. |
| A publisher didn't answer | We couldn't finish looking. Spicy Regs didn't answer, so its tables weren't checked. Try Spicy Regs again. |
| It can't be done here | This publisher doesn't share the rows. Ask them for a copy. |

Never let the second look like the first. A reporter could print "there is no record of it" when all that happened was a slow server. The [list of states](../style-guide/src/data/states.ts) covers the rest.

## Lines we fixed

An audit on December 23, 2026 found 90 lines to change on the nine pages, and 23 that could mislead. These are the ones to learn from.

| Where | Before | After | What was wrong |
| --- | --- | --- | --- |
| Home | Find public data and know what you're using | Open public data and see how it connects | It could describe any data portal. It didn't say what a visitor can do here. "Open any table" came between, and didn't say what the tables hold |
| Every page, under the name | Explore data that stays with its publishers | Nothing. The line is gone | Where files are kept matters to publishers. Visitors came to use a table |
| Home, examples | Organization cross-registry identifier crosswalk | Hearing witnesses, with their job and organization | Say what a table holds, not what a query is called |
| Dataset, coverage | 30,738 votes: the House from 1990, and the Senate, up to 2026. | 30,738 votes up to 2026. House votes start in 1990. The Senate's start date isn't stated here. | It hid a gap that a "first since" claim depends on |
| Dataset, date | Updated December 1, 2026 | Published December 1, 2026 | Three different dates shared one label |
| Rows, count | The whole table has 30,738 rows. The rest are not counted here. | These counts cover only the rows opened here. The whole table has 30,738. | The reader had to work out what the counts covered |
| Connections | 2 datasets carry a program code | 2 tables include a program code | Tables don't carry things |
| Connections, shared things | State. Changes to Denali Commission awards | State | The second line came from one of the 26 tables that use the list |
| Connections, none | Nobody has written down a link from this data to any other. That does not mean none exists. | No publisher here lists a link to this table. There may be links they haven't listed. | We can't speak for everybody |
| Changes | Four columns left, two arrived | Four columns removed, two added | "Four columns left" can mean four remain |
| Sources, inputs | Used to build this dataset | Sources listed for its group. The publisher lists these for a whole group, so this table may not have used all of them. | The catalog often lists inputs for the whole group |
| Sources, checks | Its one check has no clear result | One check is listed, but it wasn't run | A check that never ran read like one that did |
| Catalog won't open | The data itself is with its publisher and has not changed. | This tells you nothing about the data itself, so try again before you draw a conclusion. | We can't know that |
| Rows, end not known | The source did not say whether there are more rows. | We couldn’t tell whether there are more rows. | "The source" can be the publisher, the agency or this site. We are the ones who don't know |
| Anywhere a fact is blank | The publisher doesn’t say which dates it covers. | Not filled in: dates or places covered. | The note above it gave the dates. Naming the blank is enough, because "may say more" sends people to look for what may not be there |
| Sources, no source named | To confirm a value, check the sources named above. | To confirm a value, ask Spicy Regs where it came from. | Nobody can check a source that isn't named |
| Linking tables | Links Bills and Votes | Links “Bills” and “Votes” | A title can hold "and" or a comma |
| Rows, small table | 14 rows, which is the whole table | Showing all 14 rows | Shorter, and nothing to work out |
| Follow, paths | Copy path receipt (Markdown) | Copy these steps as text | Nobody asks for a receipt |

### Why they went wrong

1. **The code mixed different facts before anyone wrote a sentence.** Two check results, or three dates, became one value, and no wording could tell them apart. Keep them apart in the code and write a sentence for each.
2. **The site spoke about the data when it only knew about its own reading.** Say what this site checked, not what must be true.
3. **Words from the code reached the page.** Layout, carry, join and row meaning are names for programmers.
4. **A line about one thing was shown for a group.** The words were true of one table and wrong for the rest.
5. **The same line lived in the viewer and in the style guide.** Both copies had to be found. Change both.

### Keep it fixed

The [content inventory](content-inventory.md) lists every line on the pages. When you change words, run `npx tsx scripts/content-inventory.ts` in `viewer/` to update it. A test fails if you forget, or if a retired phrase comes back to the viewer or the style guide's screens. To propose a rewrite, add it to [content-review.json](content-review.json).

## Introduce DDK

The site is the **DDK Data Warehouse**, by TealWolf Consulting. Use the full name once, then "DDK" or "this site".

The name, and leading with tables instead of how the site is built, were decided by the product's owner. The exact headline is a working choice.

**First, say what the visitor can do:** open any table in the warehouse, make sense of it, and see which other tables it connects to, by yourself or with an AI assistant. The front page opens with this and a search box. The line under the headline names a few subjects, so a newcomer can picture what is here. Next it explains how the data connects. It answers one question that takes three tables, with a link to the rows behind each part, then draws one real table's links, and says that the visitor's own AI assistant can use the same links to find real rows. That is the main value. Tables to open come after that, and then one table opened on its rows, labeled as an example. Say what "connects" means beside the drawing, not in the opening lines: tables mention the same thing, such as a state.

DDK is the viewer for the tables. It isn't a search engine for government records, and other kinds of data can join. Don't name a subject in the headline. Examples can come from any table here, named as a table.

**Don't open with how the site is built.** "Federated", "many publishers" and "the data stays where it is" answer a publisher's question, not a visitor's. Keep them for [Add your data](../src/pages/add-data.astro), where they are the reason to join. Do name the publishers under the search box, as tags that open their tables: "every table" needs a "whose".

**Then why to rely on it:** DDK shows what a public dataset covers, what it leaves out and where it came from.

**In a paragraph:** Public data is easy to download and easy to misread. DDK puts what the publisher knows beside the rows: what one row is, what is missing, who recorded it and what it connects to. Where the publisher hasn't said, DDK tells you. Read it in plain words, then follow it back to the source.

**For a newsroom:** Before you publish a number, see what it counts, what could make it wrong and who to credit.

Promise only what a reader can see on the page. Don't write "trusted", "verified", "complete" or "the largest". Say what was checked and by whom. DDK shows a publisher's data and doesn't vouch for every fact in it. Lead with a real question that the data can answer, not a list of features.

## Test it before it ships

Give the page to someone who doesn't know the subject. After two minutes, ask them:

1. What is this about?
2. What is one row?
3. What is missing?

Give it to someone who works with data. Ask them to write one sentence they would publish, with a credit line. Then check that sentence against the original source.

If either person gets it wrong, change the words. Don't explain it to them.

## For people who maintain a catalog

Fix the wording where the publisher keeps it, then regenerate the catalog. Never edit a captured copy, and never patch a description in the viewer.

| Answer | Where it goes |
| --- | --- |
| What it is | Dataset `title` and `description` |
| What one row is | `rowMeaning` |
| What a shared thing is called | The name of the `concept`, in everyday words |
| That a table only links others | The tag `kind:linking` on the dataset. Its title still says what it links |
| What a column holds | Column `businessName` and `description`, with units and codes |
| What a count counts | The first sentence of the column's `description`. The site shows it beside the number, in answers and in the text for AI assistants. Say what is counted and what a reader could mistake it for: "Comment records posted on Regulations.gov, not comments received." |
| What it covers and leaves out | `coverage` in the [publisher extension](publisher-extension.md) |
| What could catch you out | `cautions` in the publisher extension |
| Where it came from | `publishers` in the publisher extension, or the version's `sources`. Name the original source, not only yourself |
| When it was updated | `sourceUpdatedAt` in the version's `dates`, or `dates` in the publisher extension. `publishedAt` is shown as the day the files were published, never as an update |
| Who to credit, and the terms | `publishers`, `citation` and `terms` in the publisher extension |
| What you don't know | `unknowns` in the publisher extension |
| A question people ask | Query `title` and `notes`, or a publisher guide |

Five of these are the facts every table is judged by: where it came from, when it was updated, what it covers, what it leaves out and the terms of use. The site works them out once, in `src/lib/screens/facts.ts`. The dataset page, Sources, copied code and the text for AI assistants show that one answer, and the credit line uses its source and date. A blank one is shown as blank. The site never takes a fact out of a description, so a source named only in a sentence still counts as not named.

- **Don't publish a stored name as a title.** "Dim state" is a table name. "U.S. states and territories" tells people what it holds. The same goes for the titles of questions.
- **Don't guess a fact to finish a sentence.** `amount_cents` doesn't tell you the currency, or whether tax is included. `current` in a name doesn't mean a dataset is the one to use. Ask the publisher.
- **Don't count people when you have appearances.** Ten rows for witnesses may be one witness ten times.
- **Keep check results exact.** Passed and failed apply only to the check named. `not_run` means it wasn't run. `unknown` means the result isn't known. A matching fingerprint shows that two files are identical, not that the facts in them are true.
- **Label made-up data and AI-made data** in the title or the first sentence. A column called "model" is not proof of AI.
- **Date every publisher guide.** Name its author, its evidence and what should trigger a review.
- **Before you publish,** compare the new catalog with the last one. IDs, exact values, blanks and access limits should not have changed because you edited the words.

Rules D6 to D11, D29 and D30 in the [data standard](../../docs/standards/data.md) set the matching requirements.

## Why these rules

- **Reporters word claims by completeness.** Interviews with 36 data journalists found that they make absolute claims when a dataset is a "closed universe" and add words like "at least" when it is open. They also described missing documentation and method changes nobody wrote down. [Dirty Data in the Newsroom](https://arxiv.org/pdf/2507.07238)
- **People look for scope and origin.** In a study of 69 students' search diaries, what the data covered, its format and where it came from were the most common things they mentioned. Its suggested template opens with one sentence describing the dataset. [Koesten and others](https://arxiv.org/pdf/1810.12423)
- **Numbers about doubt cost little trust.** Across five experiments with 5,780 people, putting a number on uncertainty lowered trust only slightly. Vague words lowered it more. [Van der Bles and others](https://pmc.ncbi.nlm.nih.gov/articles/PMC7149229)
- **Experts like plain words too.** The UK's Office for National Statistics [says so in its guidance](https://service-manual.ons.gov.uk/content/writing-for-users/plain-language). [Nielsen Norman Group](https://www.nngroup.com/articles/plain-language-experts/) heard the same from specialists in science, technology and medicine, but doesn't say how many it spoke to.
- **Blanks, zeros and units cause real errors.** The [Quartz guide to bad data](https://gijn.org/stories/the-quartz-guide-to-bad-data), written for reporters, sends them back to the source for all three.

The six answers, the verb table and the rewrites are our own judgment, built on that work and on a review of our nine pages. No newcomer or journalist has tested them on DDK yet.
