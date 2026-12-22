# Hard-case catalog example

Forty real public datasets whose published metadata is awkward to display. Use it to check that a screen built from metadata still works when a title runs to 431 characters, a table has 700 columns, or nobody wrote a description. Nothing was shortened, padded or tidied: typos, markup and gaps are the publishers' own.

The catalog holds metadata only. It has no rows, versions, runs or check results, so a reader must show those as absent.

| Case | Where to look |
| --- | --- |
| Very wide table | `covid19`: 700 columns. `out-censusdp1tract-counties`: 196. `budget`: 72 |
| No column descriptions | `covid19` (0 of 700), `budget` (0 of 72), `birdstrikes`, `movies` |
| No dataset description | `ncei-0086075` |
| Very long title | `ncei-0315508` (431 characters). Three cruise titles of 373 to 378 characters differ only in the cruise, dates and accession |
| No title, only a table name | The 22 PUDL tables and `covid19` |
| No column list | `earthquakes`, the five `ncei-` datasets and the seven `source-` datasets |
| No source or licence stated | `movies` |
| Markup inside a description | The PUDL tables (reStructuredText) and `penguins` (Markdown links) |
| Awkward column names | `budget`: `1962`, `TQ`, `On- or off-budget`. `birdstrikes`: `Cost Total $` |
| Dozens of tags | The `source-` datasets |
| Many connections | `core-eia-codes-energy-sources`: 13 incoming keys, 11 of them from `core-eia860-scd-generators` |
| Keys of two and three columns | `core-eia860-assn-boiler-generator` to `core-eia860-scd-generators` |
| Several datasets from one source | `source-eia860` and `source-eia923` feed most PUDL tables |
| Editions of one series | The three NOAA Ship Pisces cruises |
| No connections at all | `penguins`, which is otherwise complete |

## How connections are recorded

- **Shared keys.** The 36 relationships are foreign keys that PUDL declares between two tables in this example. Keys to PUDL tables outside the example are left out. None has been tested against rows here.
- **Shared sources.** Each PUDL product has input ports for exactly the sources PUDL lists for its tables. The ports show which sources were used, not which columns came from them.
- **Series.** The three cruise datasets share one series because each description places its cruise in the Ecosystem Monitoring Cruises. The series ID and title are ours.

No link was inferred from matching column names.

## Where the metadata came from

Retrieved December 22, 2026.

| Datasets | Source | Licence of the source metadata |
| --- | --- | --- |
| 22 PUDL tables and 7 sources | `catalystcoop.pudl` 2025.12.1 on PyPI, `pudl.metadata`. Wheel SHA-256 `1f751284c1938bbb937934e947b6a3a3ef543e59c7f519a2b3498d88ca1c463d` | MIT, [copy](licenses/catalystcoop-pudl.txt) |
| `penguins`, `budget`, `birdstrikes`, `movies`, `earthquakes` | `vega-datasets` 3.3.1 on npm, `datapackage.json`. Archive SHA-256 `d357ea6b28c5b6771158e6ca8b33b40533ccfbe863a0a084c5644004260ef5de` | BSD-3-Clause |
| `covid19` | `tensorflow-datasets` 4.9.10 on PyPI, `structured/covid19/covid19.py`. Wheel SHA-256 `7ec065f0a628e28152b487ba9cbe72fa36d3854705d9f3abd04c6cf5d7a91527` | Apache-2.0 |
| Five NCEI accessions | OpenAlex records W7108337589, W7204165827, W7221043519, W7164580220 and W2910060229 | CC0 |

Two limits follow from these sources:

- `covid19` is the table as TensorFlow Datasets defines it. The original project documents its columns separately.
- `ncei-0086075` has no description in its OpenAlex record. NCEI's own page has one.

Titles, descriptions, column names, column types, required flags, primary keys, foreign keys, tags, licences and dates are copied. Contract, product and dataset IDs are ours, as are product names that combine sources, the wording of each relationship, and the `1.0.0` version on NCEI datasets. PUDL's allowed-value lists are left out. Its units are kept as custom properties, which the public catalog withholds.

## Rebuild the catalog

```sh
ddk catalog examples/hard-cases/project.ddk.json \
  --disclosure-policy examples/hard-cases/disclosure.json \
  --output /outside/repository/hard-cases
```

The viewer keeps a copy of the result in `viewer/fixtures/applications/hard-cases`. To open it:

```sh
cd viewer
DDK_VIEWER_APPLICATIONS=hard-cases npm run dev
```

After changing a definition, update its digest in the project's `urn:ddk:publisher:discovery` records, rebuild, replace the viewer copy, and update the lock digest in `viewer/src/server/registry.ts` and `capture.json`. `tests/catalog/test_hard_cases.py` fails if the copy is out of date.
