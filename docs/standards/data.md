# Data standard

How to describe a dataset so that people can trust it, use it and connect it to others. It is for anyone who writes or reviews a DDK catalog.

The [specification](../specification.md) and [schemas](../../schemas/0.1/) define the formats and win over this page. The [catalog content guide](../../viewer/docs/content-guide.md) owns the wording of descriptions. The [information architecture standard](information-architecture.md) covers how the pieces are organized and shown.

**Must** is required. **Should** is the default; give a reason when you do otherwise. "Checked by" names what catches a mistake. "Policy" means your project can turn the check on, and nothing checks it until you do. Rules marked **new** start with this page.

`tests/test_data_standard.py` checks this repository's own examples for rules D3, D7 to D10, D14 to D16, D22 and D25. It does not look at your catalog. The [hard cases](../../examples/hard-cases/README.md) are left out because they copy real publishers' gaps on purpose.

## The minimum for a published dataset

A dataset is ready to publish when a stranger can answer these questions from its metadata alone.

| Question | Where the answer goes |
| --- | --- |
| What is it called? | `businessName` on the dataset |
| What is one row? | `dataGranularityDescription` |
| What is it for, and what is it not for? | `description.purpose`, `usage` and `limitations` |
| Which columns identify a row? | `primaryKey`, or the `rowIdentity` property |
| What does each column mean? | `description` on each column, with `businessName` as a short label |
| Where did it come from? | `role`, `origin` and the recorded sources |
| What does it cover, and what is missing? | `coverage` on the exact version |
| What does it connect to? | Declared relationships |
| What was checked? | Quality results tied to the exact version |

If you do not know an answer, say so. Never guess, and never leave a reader to assume the best.

## Names and identity

| ID | Rule | Checked by |
| --- | --- | --- |
| D1 | Aliases must be lowercase words joined by hyphens, such as `current-roll-call-votes`. | `ddk check` |
| D2 | Columns you design should be `snake_case`. Columns copied from a publisher must keep the publisher's exact names. | Review |
| D3 | Identities must be absolute URIs and must not change when a title, file or address changes. Use `urn:<owner>:<scope>:dataset:<name>`. [DDK-MODEL-001][] | Review |
| D4 | Any change to a published definition must get a new version. The same identity and version must never have two contents. [DDK-REF-002][] | `ddk check`, within one project |
| D5 | **New.** Choose the version number by its effect on users. Major: a column, key or meaning changed or went away. Minor: something was added. Patch: only wording changed. | Review |
| D6 | Titles must name the subject in plain words. **New:** aim for 48 characters or fewer. Put the long official name in the description. | `tests/test_data_standard_proposed.py` for the examples, `ddk review` for jargon and repeats, review |
| D7 | Column labels should be 60 characters or fewer. | Review |

## Rows and columns

| ID | Rule | Checked by |
| --- | --- | --- |
| D8 | Every dataset must say what one row is, in one sentence that stands on its own. | Review |
| D9 | Every dataset must declare what makes a row unique, or say that nothing does. Use `primaryKey` or `rowIdentity`, not both. `rowIdentity` wins if both are present. [DDK-POLICY-002][] | Policy `row-identity` |
| D10 | Every column must have a description. State its unit, currency, time zone and code list where they apply. A number should also declare what zero and blank mean. | Policy `number-meaning` where a project turns it on ([DDK-POLICY-010][]); review |
| D11 | Missing, null, empty text and an empty list mean different things. Say which ones can occur and what each means. | Review |
| D12 | Money and identifiers must use exact types. Store an identifier as text if it can start with a zero. | Review |
| D13 | A column calculated from others must name them and show the logic. [DDK-POLICY-007][] | Policy `view-sources` |
| D37 | **New.** Give a table or column the other names people search for in ODCS `synonyms`. Mark the date that says when a row happened with `is_time: true`, and a number that must not be added up with `default_aggregation: none`, in the `semantics` property. [DDK-CATALOG-004][] | `ddk check`, for names and values it doesn't know |

## Where data came from

| ID | Rule | Checked by |
| --- | --- | --- |
| D14 | Every dataset must have a `role`: `original`, `source_record`, `derived`, `application` or `evidence`. | `ddk check` rejects other values and reports a missing one |
| D15 | Every dataset should have an `origin`: `publisher`, `third_party`, `rule`, `human` or `model`. An `original` must come from a publisher or third party. Do not use the older value `derived`. | `ddk check` |
| D16 | Data made by a model must name the model, its version, its configuration and whether a person reviewed it. | `ddk catalog` adds a note, but still passes |
| D17 | Never change an original to fix it. Put the correction in a new dataset that names its source. | Review |
| D18 | Data must flow one way, from originals toward answers. [DDK-POLICY-006][] | Policy `layer-order` |
| D19 | Source records must keep the exact address, time retrieved and fingerprint. [DDK-CATALOG-003][] | `ddk catalog`, for the facts it is given |

The usual layers are original (L0), source (L1), extracted (L2), linked (L3) and answers (L4). Use a layer only when it has a job. State it once, in the `layer` field of `project.ddk.json`. An older folder name or `layer:` tag still works, but `ddk check` fails if they disagree. Leave it out if you don't know: nothing guesses it.

Tag a table `kind:linking` when each row only says that one thing goes with another, and any other columns only say how the match was made. State a relationship for each side, because the viewer lists the table with the datasets it joins and not in search results. Leave the tag off when the link is news in itself, such as a cosponsor, a vote or a grant.

## Connections

A connection is a claim that rows in two datasets belong together. It is worth as much care as a column.

| ID | Rule | Checked by |
| --- | --- | --- |
| D20 | Declare every connection a reader can rely on. Matching column names are not a connection. [DDK-CATALOG-004][] | Review |
| D21 | Each must state the columns on both sides, how many rows match how many, which releases it covers, what a blank key does and what happens when nothing matches. | `ddk check` |
| D22 | `meaning` must be a sentence a newcomer understands: "Each vote was cast by one senator", not "votes.senator_id joins senators.id". | `ddk check` finds it missing; review judges it |
| D23 | The target must be a complete key. If it is not, declare a different relationship. | `ddk catalog` |
| D24 | Record how many rows matched in `joinMetrics` when you have measured it. If you have not, leave it out. Never estimate. | Review |
| D25 | When some rows cannot match, use `unresolved_allowed` and give the reason in `unresolvedReason`. | Review |
| D26 | A link between catalogs must name the exact version on each side. Use `version_pair`. See the [federation guide](../federation.md). | `ddk catalog` |
| D27 | Use the same `concept` for the same kind of thing in every dataset. Mark it `identifier` only when its values name exactly one thing. An identifier can create links to other catalogs when that option is on. [DDK-POLICY-004][] | Policies `vocabulary` and `concept-joins` |
| D28 | A shared concept alone is not proof that rows match. | Review |

## Facts that change

| ID | Rule | Checked by |
| --- | --- | --- |
| D29 | Do not write row counts, file sizes, fingerprints or "as of" dates in descriptions. Record them on the exact version. [DDK-POLICY-008][] | Policy `prose-no-decaying-facts`; `ddk review` compares some notes with the data |
| D30 | State coverage on each version: complete, partial or unknown, and of what. The first and last dates found do not prove that everything between them is present. | Review |
| D31 | Keep "there were none", "we did not look", "we looked and failed" and "we do not know" separate. [DDK-CATALOG-006][] | Tests in DDK; review for your data |
| D32 | Use one status: `proposed`, `draft`, `active`, `deprecated` or `retired`. `active` does not mean the data is available or correct. [DDK-POLICY-009][] | Policy `status-vocabulary` |

## Quality and publishing

| ID | Rule | Checked by |
| --- | --- | --- |
| D33 | A quality check must say what it tests and which columns it uses. [DDK-POLICY-003][] | Policy `quality-fields` |
| D34 | A result belongs to one exact version. Never carry a pass over to the next one. [DDK-CATALOG-005][] | `ddk catalog` |
| D35 | A public catalog must be made with a disclosure policy that lists what may be shown. Never put secrets or private paths in metadata. See the [catalog API](../catalog-api.md). | Tests in DDK; review of your policy |
| D36 | Published data should name its license or terms, how to cite it, its known problems and who to contact. See the [publisher extension](../../viewer/docs/publisher-extension.md). | Review |

`ddk review` warns about some of these before publishing. The [operator guide](../operator-guide.md#review-what-readers-will-see) lists what it looks for.

## Turn on the optional checks

**New.** A published project should turn on the policies named above. This one covers D9, D29 and D32:

```json
{
  "specVersion": "0.1",
  "kind": "policy",
  "id": "urn:example:policy:data-standard",
  "version": "1.0.0",
  "rules": [
    { "id": "rows-are-identified", "check": "row-identity", "dataset": "/source/readings" },
    { "id": "no-changing-facts", "check": "prose-no-decaying-facts" },
    { "id": "known-status", "check": "status-vocabulary", "allowAbsent": false }
  ]
}
```

`row-identity` names one dataset, so add one rule for each. Register the policy in the **root** project. Without an `artifacts` list, the last two kinds of rule cover only the project that holds the policy and the projects imported below it. In a side project such as `governance`, they pass without looking at your datasets. If the policy has to live there, list each contract in `artifacts`.

The [layered](../../examples/layered/data-standard.ddk.json) and [nested](../../examples/nested/data-standard.ddk.json) examples turn on all three. The [layered example](../../examples/layered/README.md) also shows the layer, view and concept policies working together.

[DDK-CATALOG-003]: ../specification.md#DDK-CATALOG-003
[DDK-CATALOG-004]: ../specification.md#DDK-CATALOG-004
[DDK-CATALOG-005]: ../specification.md#DDK-CATALOG-005
[DDK-CATALOG-006]: ../specification.md#DDK-CATALOG-006
[DDK-MODEL-001]: ../specification.md#DDK-MODEL-001
[DDK-POLICY-002]: ../specification.md#DDK-POLICY-002
[DDK-POLICY-003]: ../specification.md#DDK-POLICY-003
[DDK-POLICY-004]: ../specification.md#DDK-POLICY-004
[DDK-POLICY-006]: ../specification.md#DDK-POLICY-006
[DDK-POLICY-007]: ../specification.md#DDK-POLICY-007
[DDK-POLICY-008]: ../specification.md#DDK-POLICY-008
[DDK-POLICY-010]: ../specification.md#DDK-POLICY-010
[DDK-POLICY-009]: ../specification.md#DDK-POLICY-009
[DDK-REF-002]: ../specification.md#DDK-REF-002
