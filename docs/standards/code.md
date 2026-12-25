# Code standard

How to write and change code in this repository: the Python package in `src/ddk`, the viewer in `viewer`, and their tests.

The [specification](../specification.md) says what DDK must do, and [AGENTS.md](../../AGENTS.md) sets the project's boundaries. If this page disagrees with either, they win. The [data standard](data.md) covers catalog metadata, and the [information architecture standard](information-architecture.md) covers how it is organized and linked.

**Must** is required. **Should** is the default; say why in the pull request when you do otherwise. "Checked by" names what catches a mistake. "Review" means only a person does. Rules marked **new** start with this page.

## Both languages

| ID | Rule | Checked by |
| --- | --- | --- |
| C1 | Domain code must not know about particular datasets or publishers. Put publisher facts in the catalog. Code for one publisher must sit in its own named adapter or folder. | `tests/test_no_catalog_names.py` for the names in the SpicyGov federation profile, review |
| C2 | Services must be passed in. Choose concrete adapters only where the application is assembled: `cli.py` and `platform.py` in Python, the container in the viewer. [DDK-ARCH-001][], [ADR-009](../architecture-decisions.md#adr-009--inject-services-at-useful-application-boundaries) | Review |
| C3 | Add an interface only for a use that exists today. | Review |
| C4 | Never turn missing evidence into a pass. Keep `passed`, `failed`, `unknown` and `not_run` separate through every layer. [DDK-RESULT-001][] | Conformance cases |
| C5 | Every read, loop over outside input and external call must have a limit. Reaching it is an error, never a shortened result shown as complete. [DDK-SAFE-003][] | Tests, review |
| C6 | Every error a user or caller can meet must have a stable code and a message that says what to do next. Never reuse a code for another meaning. [DDK-RESULT-005][] | `tests/test_diagnostic_families.py` for the families, tests, review |
| C7 | Never put secrets, private paths or signed addresses in code, fixtures, logs or errors. [DDK-SAFE-002][] | `tests/test_code_standard.py` finds private paths and common key formats; review for the rest |
| C8 | Numbers must stay exact. Do not pass identifiers, decimals or large integers through floating point. [DDK-SYNTAX-004][] | Tests |
| C9 | **New.** New and changed code must meet this page. Do not reformat or clean up unrelated code in the same change. | Review |

## Python

| ID | Rule | Checked by |
| --- | --- | --- |
| C10 | The core must work offline and must not import an adapter. [DDK-CONF-002][] | `tests/test_cli.py` |
| C11 | Import an optional package (`mcp`, `rdflib`, `duckdb`, `boto3`) inside the function that needs it. If it is missing, the error must name the extra to install. | `tests/test_code_standard.py`, `tests/test_optional_extras.py` |
| C12 | Do not import from `ddk.adapters` at module level outside `src/ddk/adapters/`. Import inside the function that assembles the service. | `tests/test_code_standard.py` |
| C13 | Read and write JSON with `parse_json` and `json_dumps` from `ddk.documents`. They keep exact decimals and refuse duplicate keys and `NaN`. | `tests/test_code_standard.py` |
| C14 | Replace a file with `write_json_atomic` from `ddk.locks`, or the same steps: temporary file, flush, replace. | Review |
| C15 | Run other programs with a list of arguments, a time limit and limited output. Never use `shell=True`. | `tests/test_code_standard.py` |
| C16 | Data records should be frozen dataclasses. | `tests/test_code_standard.py` |
| C17 | Pass observed times in as arguments, so the same input gives the same output. | `tests/test_code_standard.py` |
| C18 | **New.** New public functions must have type annotations for arguments and results. | `tests/test_code_standard_proposed.py` |
| C19 | **New.** Raise `DocumentError`, `CatalogError` or another coded error for bad input. Keep plain `ValueError` for programming mistakes. | `tests/test_code_standard_proposed.py` for new `ValueError`s, review |

`tests/test_code_standard.py` lists every function that is allowed to break C13, C15, C16 or C17, with the reason. Add to a list only when the rule cannot apply. An entry that nothing uses fails the test.

## Viewer

| ID | Rule | Checked by |
| --- | --- | --- |
| C20 | `src/domain` must import only from `src/domain`. | `viewer/tests/unit/code-standard.test.ts` |
| C21 | Code that runs in the browser must not import `src/server` or a `node:` module. That covers `.ts` and `.tsx` files in `components`, `features`, `lib` and `domain`. An `.astro` file renders on the server, so it may. | `viewer/tests/unit/code-standard.test.ts`, `npm run build` |
| C22 | Every route under `src/pages/api` must use `withApi` and get its services from the request container. | `viewer/tests/unit/code-standard.test.ts` |
| C23 | Report failures with `fail(code, message, status)`, using a `snake_case` code. | `viewer/tests/unit/code-standard.test.ts` |
| C24 | Take sizes and times from `LIMITS` in `src/server/shared.ts`. Do not write a second copy of a limit. | `viewer/tests/unit/code-standard.test.ts` finds unnamed deadlines; review for sizes |
| C25 | A server feature must work in both the Cloudflare and Node builds, or say plainly that it is not available. | `npm run build`, `npm run build:node` |
| C26 | Keep TypeScript strict. No `@ts-ignore` or `@ts-expect-error`. **New:** no new `any`; use `unknown` and check it. | `npm run check` for strictness, `viewer/tests/unit/code-standard.test.ts` for silenced errors, `viewer/tests/unit/code-standard-proposed.test.ts` for `any` |
| C27 | **New.** Format new files with the viewer's Prettier settings. | `viewer/tests/unit/formatting.test.ts`; review for `.astro` files |
| C28 | Screens must follow the [style guide](../../viewer/docs/style-guide.md). Use its theme values, not new colors. | `viewer/tests/unit/code-standard.test.ts` finds new colors, `npm run guide:test` checks the guide itself, review for the rest |

## Tests

| ID | Rule | Checked by |
| --- | --- | --- |
| C29 | Work out the expected result independently. Never copy it from the code being tested. [DDK-TEST-001][] | Review |
| C30 | **New.** A bug fix must come with a test that failed before the fix. | Review |
| C31 | A test for a refusal must check the error code and the decision, not only that something failed. | Review |
| C32 | A new or changed requirement must have a conformance case and evidence in `conformance/`. | `tests/core/test_conformance.py` |
| C33 | A new screen must be tested with the [hard cases](../../examples/hard-cases/README.md), in light and dark, on a wide and a narrow screen, and with automated accessibility checks. | `npm run test:browser` once the test is written |
| C34 | Do not skip or loosen a test to make it pass. A test that needs something missing must report itself as skipped, with the reason. | `tests/test_code_standard.py` and `viewer/tests/unit/code-standard.test.ts` find a missing reason; review for the rest |

## Making a change

1. Read the requirement you are changing. A change to a document's shape needs the specification, the schema and the conformance cases in the same pull request.
2. When goals compete, put performance first, then quality, then transparency. None of them permits hiding an unknown result.
3. Run the checks for what you touched.

   | Part | Command |
   | --- | --- |
   | Python setup | `uv sync --frozen --extra dev --extra conformance` |
   | Python tests | `uv run --no-sync pytest tests/ -p no:cacheprovider -q` |
   | Viewer, from `viewer/` | `npm test`, `npm run check`, `npm run build`, `npm run build:node`, `npm run test:browser` |
   | Style guide, from `viewer/` | `npm run guide:test` |

   Many tests need the DocSpec program. Continuous integration builds it at the pinned revision. If you do not have it, report those tests as not run.
4. Record what you ran in [verification](../verification.md), including what you did not run. Put open work in the [backlog](../work-backlog.md).
5. Keep one purpose per pull request. Start the subject with a verb, such as "Fix" or "Add".
6. Pin new dependencies in the lock file, and pin each GitHub Action to a commit.
7. Merging is not publishing. Publishing a package, catalog or site needs the owner's approval.

[DDK-ARCH-001]: ../specification.md#DDK-ARCH-001
[DDK-CONF-002]: ../specification.md#DDK-CONF-002
[DDK-RESULT-001]: ../specification.md#DDK-RESULT-001
[DDK-RESULT-005]: ../specification.md#DDK-RESULT-005
[DDK-SAFE-002]: ../specification.md#DDK-SAFE-002
[DDK-SAFE-003]: ../specification.md#DDK-SAFE-003
[DDK-SYNTAX-004]: ../specification.md#DDK-SYNTAX-004
[DDK-TEST-001]: ../specification.md#DDK-TEST-001
