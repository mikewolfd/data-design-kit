# Using an assembled catalog

This guide is for Python code that builds, reads or queries a catalog. To use the command line, see the [operator guide](operator-guide.md). For the viewer, see [connecting a catalog owner](../viewer/docs/adapters.md).

- [Results of an assembly](#using-an-assembled-catalog) and [local SQL](#bounded-local-sql-consumers)
- [Recipes and definitions](#recipes-and-definitions)
- [Relationship profiles](#application-relationship-reasoning)
- [Public views and disclosure](#public-views)
- [Managed job catalogs](#managed-job-catalogs)

`ddk.catalog.assemble_catalog` gives an application the catalog, check report, and exact companion bytes from one assembly. It lets discovery and preparation use supported definitions while preserving unresolved qualification. It also supplies complete output files when the requested checks pass.

```python
from ddk.catalog import assemble_catalog

result = assemble_catalog(
    project_path,
    required_groups=("catalog.relationships", "catalog.qualification"),
)
```

| Result | Meaning |
| --- | --- |
| `report` | Check outcomes and diagnostics safe for the requested audience |
| `local_report` | Full internal diagnostics; keep these local |
| `local_catalog` | Full admitted metadata from the same assembly, before disclosure; keep this private |
| `catalog` | Structurally admitted, audience-filtered catalog, or `None` when admission failed |
| `companions` | Immutable mapping of catalog-relative paths to exact admitted SQL and other companion bytes |
| `artifacts` | Immutable mapping containing the complete standard output set, populated only when the report passes |
| `local_artifacts` | Explicitly requested private standard output set from the same assembly; never deliver through public artifact routes |

An admitted catalog can accompany `failed`, `unknown`, or `not_run` qualification. Check the report before treating data as qualified. `artifacts` includes `catalog.ddk.json`, `catalog.report.json`, `catalog.lock.json`, and the requested companions. Passing these files to a publisher does not replace that publisher's authority or DocSpec's guarded selection.

The existing `build_catalog` function delegates to the same assembly and returns `local_report` for compatibility. Supplying `output` uses the existing atomic directory writer and the same prepared bytes. A missing required result leaves the prior output set intact. Callers do not need to rebuild source definitions or reopen SQL to construct discovery metadata.

Use `local_catalog` for private writer validation that needs complete definitions while `catalog` supplies the public view. Both come from the same captured source snapshot. A public disclosure failure can leave the admitted private metadata available; structural admission failure leaves it `None`. This private field does not prepare another output set, and its presence does not establish qualification. `companions` and `artifacts` continue to follow the requested audience.

For a service that must keep native storage references private, request `include_private_artifacts=True` on an explicit public assembly. A passing result then supplies `local_artifacts` as a second standard set, using the same admitted definitions, metadata and original SQL bytes. The private lock records `urn:ddk:catalog:paired-public-view:1`: the exact public lock SHA-256, catalog ID, and explicit public/local aliases for each disclosed dataset ID. The public set contains neither that mapping nor the private lock. No second source load or data scan occurs. This option does not write the private set; stage each immutable set and configure both externally selected lock pins before starting a reader.

`ddk.catalog_delivery.load_catalog_artifacts` captures a complete standard set under byte and file limits, checks its schemas and digests, and rejects mixed, missing, extra, linked or special files. It never follows source-inventory locations or reads data payloads. `verify_catalog_pair(public, local)` requires both external pins and the private lock's exact public association; it also checks version, representation, release membership, selection, recipe-input and SQL meaning. It returns the assembly's explicit alias mapping. Consumers must authorize client IDs from the public view and compare the observed native field tree against the public disclosed definition. The full private definition does not grant access to withheld fields. Partial field disclosure requires provider-level projection before unrestricted SQL can be offered.

## Bounded local SQL consumers

`ddk.catalog_query.execute_catalog_sql` reads explicitly bound versions from one externally pinned local catalog. Callers supply `expected_lock_sha256`, a mapping of SQL table names to exact version IDs, SQL, an injected `DocSpecAdapter`, an owned scratch path and permitted data roots. The local profile admits single Parquet files and exact flat Parquet directories. It checks the available representation, selected paths, file sizes, member limits and byte allocation, then asks DocSpec to execute read-only SQL with exact digest pins. It never resolves an implicit latest version.

The response preserves the catalog pin, version bindings, SQL digest and native receipt. A successful empty result has `rows: []`. More than the configured result limit produces an explicit refusal with no admitted `rows`; missing, changed or uncertain inputs cannot produce a successful answer. The default admission is 16 MiB, 128 members and 100 rows; native memory, scratch, metadata and timeout limits remain the adapter's responsibility.

DocSpec prepares the query schema natively from exact selected Parquet member schemas. Every member must share the same Arrow schema. By default, query results keep exact decimal, floating-point, timestamp, list and struct values; `NaN` and `Infinity` are returned as text. The older `exact_json=False` mode admits only scalar text, integer, boolean and null fields and refuses other output types before execution, because its serializer loses decimal precision and non-finite float distinctions. An explicit authored cast to `VARCHAR` is available when exact text is the intended result. Preparation evidence stays separate from execution evidence.

This is a trusted local composition API. Public/partially disclosed catalogs, remote services, protected native-version references and managed release selection require their maintained profiles and are refused here. It grants no publication or data-quality claim. Its file hashing is not a cold-read optimization.

## Recipes and definitions

Recipes preserve `title`, ordered `notes`, and explicit `parameterOrder`. The order must name each parameter property once. `contextualRelationships` links explanatory relationships without adding their endpoints to the query's actual inputs. Consumers can show the context without claiming that the query read those datasets.

Products carry their ODPS `name`, `type`, `domain`, `status`, `description` and `context`. Datasets carry `role`, `layer`, `origin`, contract `status`, object `description`, `tags` and `context`, plus a `contract` block with the contract-level description, context, tags, canonical URLs and the SLA entries that apply to that object. A layered map can import the same project through several paths; the assembly details record each later path in `importAliases` and every record loads once.

Request `catalog.recipes` to validate each recipe's SQL against synthesized zero-row Parquet inputs through an explicitly selected DocSpec executable (`prepare-job` plus a zero-row `docspec job` run, without opening production data payloads):

```sh
ddk catalog datamap/project.ddk.json --require catalog.recipes --docspec /path/to/docspec --format json --output build/catalog
```

Each recipe gets one report check: `group: "catalog.recipes"`, `requirement: "DDK-CATALOG-011"`, `subject` the recipe ID, `evidence: "executed"` (with retained native receipt paths and SHA-256 digests), and `passed`, `failed` or `unknown`. Diagnostics point at the recipe's SQL file with codes `CATALOG-RECIPE-TABLE`, `CATALOG-RECIPE-COLUMN`, `CATALOG-RECIPE-TYPE`, `CATALOG-RECIPE-PARAMETERS`, `CATALOG-RECIPE-RESULT`, `CATALOG-RECIPE-SQL-SHAPE` or, for `unknown`, `CATALOG-RECIPE-SQL-UNSUPPORTED`. Report metadata `recipeBindings[<recipe id>]` records `parser` (`id`, `version`, `distributionSha256`), `evidence`, and `output` (the inferred recursive ODCS column declarations). The catalog's `adapters` list names the DocSpec binary identity. A view dataset can declare its recipe as `resultDataset`; the check then proves recursively that the recipe's output columns, object fields, and array element types match the view's declared properties. Without `--docspec`, a requested check is `not_run` (`ADAPTER-CAPABILITY-MISSING`) and the command exits 2.

Projects that execute transformations as DocSpec jobs can declare `kind: "job"` artifacts (`schemas/0.1/job.schema.json`) and request `catalog.jobs` (`--require catalog.jobs --docspec /path/to/docspec`). Each admitted job becomes a `kind: "job"` production with ordered `steps` (`id`, `kind`, `sqlSha256`), binds bounded, direct `JobResult`, or managed DocSpec run receipts verified against `job_id` and `job_spec_sha256` (`CATALOG-JOB-SPEC-MISMATCH`), and evaluates optional `qualityQueries` lowered deterministically via `ddk.odcs_sql_counters.compile_odcs_quality_counters` without re-scanning Parquet files. A job may also use DocSpec catalog functions, which are reusable SQL or programs in any language. A step that runs one has `kind: "function"` and the `function` name, and each run lists the exact versions it used in `functions` (`name`, `version`, `kind`, `sha256`, `repeatable`, and the `steps`, `outputs` and `queries` that used it). DDK plans such jobs and never starts their programs.

The assembly details at `extensions["urn:ddk:catalog:assembly"]` retain resolved `datasetDefinitions`. Their `projectExtensions` records keep each source project's identifier, version, import namespace, and extension values separate. DDK preserves these values without interpreting application rules. Applications should read these admitted definitions directly rather than reconstructing a legacy metadata format from them.

## Application relationship reasoning

`assemble_catalog` and `build_catalog` accept an explicit `relationship_profile` argument. A profile supplies `identity`, an optional local `source` file, and `assess(ResolvedRelationship) -> RelationshipAssessment` from `ddk.catalog_semantics`.

The identity uses the existing tool-identity shape: an absolute `id`, exact `version`, and optional `commit` or `distributionSha256`. Supply a source file or an exact source/distribution pin. A source file must be within the permitted roots and document byte limit; the assembler reads its original bytes once for provenance. This records the supplied source, not a verified callable-to-source binding or its complete dependencies.

`ResolvedRelationship` contains the immutable declaration, ordered source keys, and ordered target keys, or `None` for an external target. Each `ResolvedKey` retains its path, native definition, shared comparison type when supported, and virtual scope. Return `RelationshipAssessment("supported", reason)`, `"failed"`, or `"unknown"`. Unsupported exact versions, types, and meanings must remain unknown.

DDK checks paths, complete keys, scopes and null policy before calling the profile. The shared `equal` rule also requires equal key counts and compatible known comparison types. A `project_rule` profile owns its matching shape, including different source and target component counts; complete unique endpoint keys still apply. DDK calls the profile only when additional declaration reasoning is needed. Exceptions and malformed results preserve unknown outcomes. The offline core neither loads nor invokes the profile; the application supplies it at catalog assembly.

A `row_position` identity supplies its declared complete key within the same release. It does not need a second `key` identity on the same virtual field. This is declaration reasoning: it establishes no generated positions, observed uniqueness, or relationship matches. The same-release restriction still applies when physical keys are also present.

Assembly details retain `relationshipProfile` and `relationshipAssessments`, with the selected identity also in adapter and lock provenance. Support describes expected comparison or reference construction. It establishes no actual matches, cardinality, data quality, or remote existence; external construction records `externalExistence: "not_assessed"`. Profile or assessment changes require metadata and applicable reader review, with unresolved domain effects kept separate from computation changes.

## Public views

An explicitly disclosed release retains its membership even when its native
reference is private. Like a version, it carries either `reference` or
`referenceDisclosure: "withheld"`. Listing its identifier in `nativeReferences`
also grants its complete native reference. If any member version is withheld,
a complete release becomes partial; partial and unknown membership stay as
declared. Selection records still require their own disclosed authority and
release. Neither membership disclosure nor a withheld reference grants data
access or establishes publication. Local owner observations require the exact
reference before disclosure.

Select a public view with an explicit disclosure policy. Its shape is defined in the [catalog schema](../schemas/0.1/catalog.schema.json). Existing identifier, alias, description, recipe, access, and evidence rules still apply. Definitions and project extensions remain withheld unless granted:

```json
{
  "definitionFields": {
    "urn:example:dataset": [[{"field": "groups"}, {"each": true}, {"field": "name"}]]
  },
  "projectExtensions": [{
    "project": {"id": "urn:example:project", "version": "1.0.0"},
    "extensions": ["urn:example:upstream-relations"]
  }]
}
```

This fragment adds grants to the ordinary policy. A field grant keeps selected fields and necessary structure, with supported types and nullability. Descriptions require `descriptions: true`. `disclosedDefinitionPaths` identifies the partial scope. Public output uses the disclosed object name and withholds unlisted siblings and private native properties. An extension grant permits its complete value. Assembly refuses the view when that value names anything the view withholds, such as an ungranted alias or namespace (`capture`), object name or record identifier; grant those names, or remove them from the extension.

Use `definitionFields: {"urn:example:dataset": [[]]}` to grant root metadata only. With `descriptions: true`, this includes the root description and synonyms without granting any child field or native/custom property. A granted field also shows its synonyms and its `semantics`. Empty paths remain invalid for identities and relationships.

Composite native type strings require a separate explicit grant:

```json
{
  "definitionPhysicalTypes": {
    "urn:example:dataset": [[{"field": "agencies"}]]
  }
}
```

Each nonempty path must resolve to an existing, nonblank `physicalType` in a disclosed dataset definition. Its complete modeled subtree must already appear through `definitionFields`; a parent field grant alone does not grant its children. An incoherent grant fails disclosure and preserves prior output. DDK copies the original type string exactly, without parsing or rewriting it.

This grant permits the entire opaque string, including any native-only names absent from the logical definition. The publisher must review that text. Modeled child coverage alone never permits it or establishes logical/native completeness. Object and array nodes remain composite even when their children are not modeled. Root `[]` grants no native type. Existing scalar type disclosure remains unchanged.

Logical-type options, such as integer bounds, timestamp formats and array limits, also require a separate explicit grant:

```json
{
  "definitionLogicalTypeOptions": {
    "urn:example:dataset": [[{"field": "agencies"}]]
  }
}
```

Each nonempty path must resolve to an existing `logicalTypeOptions` object, including an empty object, in a disclosed dataset definition. Its complete modeled subtree must already appear through `definitionFields`. DDK copies the entire options object exactly, including names in object `required` lists that have no modeled child. The publisher must review the complete value before granting it. Root, description, physical-type and parent-field grants do not grant these options or options on descendant fields. Invalid grants fail disclosure and preserve prior output. Publishing these declarations does not establish that a native reader supports them or that data passed their checks.

A public view using a relationship profile must explicitly grant the profile's exact identity ID in `identifiers`. Otherwise public assembly refuses output and preserves the full reason in `local_report`. This applies even when the ID is a `file://` URI: allowing its source record alone does not disclose its tool identity. Ordinary evidence policy still governs captured source locations.

Public output retains the granted profile identity and redacted source provenance so impact analysis can detect changes. Individual assessments and reasons stay withheld, with `relationshipAssessmentScope` explicitly unknown. Public consumer coverage also remains unknown; the comparison cannot infer private relationship or reader dependencies.

Use `report` for public responses, including early and incomplete failures. `local_report` and `local_catalog` can contain paths and private details and must stay internal.

## Managed job catalogs

`run_checked_query` accepts the `CatalogArtifacts` object returned by
`load_catalog_artifacts`, as well as its existing path argument. A captured read
requires the external lock pin and uses that capture's exact recipe and SQL
bytes. It performs no catalog, lock or SQL file reopen. The loader freezes the
captured catalog, report and lock recursively. A later delivery-directory
replacement cannot silently change a running reader's selected metadata.
The injected reader still admits the exact data references and retains native
read evidence. Public captures with withheld native references still refuse;
the application must verify its private/public pair and preserve the public
request's scope before using its private capture.

Use admitted definitions and companions to prepare the native request. Execute through DocSpec and retain its exact candidate and diagnostics. Accept the required evidence against that candidate, then assemble the qualified catalog from the accepted owner records. Finalize complete controls and select or publish through the existing authorities.

For managed jobs, use `ddk.catalog_managed_jobs.managed_job_definition` and `managed_job_metadata`. Capture the admitted production, resolved dataset definitions and original source identities before native preparation. Map every native input and output to a catalog dataset or an explicit out-of-catalog reason. Pass the captured definition identity to DocSpec unchanged. It binds interpretation and is not a native computation or reuse key.

The mapper verifies retained native request, completion, policy and accepted-qualification records. Changed definitions leave the binding unresolved and do not attach an old run to the current production. Incomplete native observations also leave that production link unresolved while preserving known outputs and the original operation. Complete admitted input membership does not establish complete row consumption. Catalog assembly reads metadata only; DocSpec retains payload custody and selection authority. Finalization must compare catalog versions and representations with the exact native candidate and output set.

### Native-table catalog observations

The catalog maps a completed version 2 `native_table` input to the catalog-only scheme `urn:ddk:catalog:docspec-native-table:1`. Its authority is `urn:uuid:<table_uuid>`, the witnessed source-table namespace. This namespace does not identify a publisher or grant permission to resolve or protect data. The exact reference value contains six fields: `metadata_location`, `table_uuid`, `snapshot`, `schema_id`, `metadata_sha256`, and `metadata_size`. Preserve the original location without normalization and retain an explicitly null snapshot.

The source-version identity excludes input aliases, operation IDs, retained paths, custody grants and observed Arrow schema bytes. Repeated observations of the same source version retain their separate owner records. `managedExecutions.inputObservations` links each input name, dataset and catalog version to its observed `schemaSha256`. The enclosing pinned receipt retains the complete original selector, Arrow schema and field IDs, custody and original-copy operation IDs. Native admission artifacts remain DocSpec-owned.

These versions have unknown current retention and no inferred representation or reader. Input consumption coverage remains unknown. Earlier unpinned selectors remain only in their original evidence. Existing disclosure rules withhold native references and private run details unless explicitly granted. DCAT supplies discovery without an access distribution; OpenLineage uses its existing opaque catalog-version fallback. This mapping adds no runtime `nativeReferenceSchemes` support and does not qualify producer provenance. The [source checks](archive/verification-2026-11.md#november-6-2026-native-table-catalog-mapping) are separate from installed qualification.

### Native producer evidence in local catalogs

For verified version 3 receipts, `extensions["urn:ddk:catalog:assembly"].managedExecutions[].producerEvidence` preserves the original native `producer_evidence` object. It contains the adoption reference, proof/model role and evidence reference; a model also retains its exact original prerequisite. Native field names and values remain unchanged. The original pinned receipt holds the full witness bytes and private descriptor details.

This field describes the recorded native check. `acceptedQualification` remains separate and can be null; producer references do not make missing acceptance pass. Catalog refresh establishes neither historical writer execution nor current proof availability and opens no referenced payloads. Existing disclosure rules withhold the local execution details from public output. [Focused source checks](archive/verification-2026-11.md#november-7-2026-local-producer-catalog-traces) cover these boundaries; native producer execution and installed qualification remain separate.

A verifier-confirmed proof has a complete empty export set. With native acceptance, complete input membership and matching captured definitions, it can produce an ordinary locked evidence catalog containing the source version and proof run. It adds no output version, field-rule success or selection. Missing acceptance and changed definitions still prevent catalog admission. An explicit request for `catalog.qualification` still needs version-bound quality obligations; excluding every output of another job still leaves its scope unknown. [Proof-only catalog checks](archive/verification-2026-11.md#november-7-2026-proof-only-catalog-scope).

### Authored field rules and native reports

Native policy acceptance establishes that its required reports passed. It does not establish that those reports cover every authored field rule. An application supplies a `NativeRuleProfile` from `ddk.catalog_native_rules` explicitly to `assemble_catalog(native_rule_profile=...)`. The profile has a versioned `identity`, source provenance, and `bindings(context, original_job)`. It receives immutable captured definitions, mappings and the exact original JobSpec, and returns typed `NativeRuleBinding` records.

Each binding names one dataset, output, authored facet, ordered field paths, report and counter column. Supported facets are `required`, `key_unique` and `key_not_null`. The application generator verifies that its original writer and SQL cover that exact facet. DDK checks the closed authored inventory, reproduces the bindings, and joins them to the exact accepted report and integer-zero result. It derives the original SQL digest from the captured JobSpec. Missing, duplicate, changed or unsupported coverage stays unknown. Metadata never selects or imports executable profile code.

Use `native_rule_artifact` to capture these bindings and original JobSpec bytes. Pin the resulting metadata by SHA-256, pass it and the same explicit profile to `managed_job_definition`, and include the pin as `native_rules` in `managed_job_metadata`. The final definition identity binds this artifact and generator provenance. Source pins establish identity; independent tests of the concrete generator and runtime still establish their supported behavior.

Schema interpretation and row-value checks remain separate. A retained nonnullable field can establish its own nonnull property. A nullable field with an authored `required` rule needs the corresponding accepted counter. Composite key nonnull evidence can combine those facts only for the same output and all key fields. It establishes no uniqueness.

Select `managed_schema_profiles={"output-alias": "urn:ddk:metadata:arrow-odcs:2"}`
on both the initial and final `assemble_catalog` calls to use the maintained
Arrow declaration mapper for that output dataset. This explicit profile checks
the complete observed Arrow field tree against
`urn:ddk:odcs:arrow-declaration:2`: names, order, nested shapes, integer/float
widths, temporal units and exact timezone spelling. Numeric `format: i64`, for
example, describes `Int64` and creates no separate row-value obligation.
Numeric bounds, strings' semantic formats, enum, object presence, array limits,
relationships and other value rules still need their own evidence.

The selection is per dataset. Unselected outputs retain the original schema
interpreter, including its existing fixed-binary spelling. Invalid aliases or
unsupported profile identifiers refuse. The selection enters the original
managed definition identity and the immutable `NativeRuleContext.schema_profiles`;
changing it cannot reinterpret an older accepted job as a newly qualified one.
Neither metadata nor an opaque SQL type string selects a profile. There is no
fallback when the explicit declaration mapper cannot preserve a type. See the
[mapping boundaries](arrow-declaration-profile.md#observing-managed-output-schemas)
and [independent cases](../tests/catalog/test_managed_schema_profiles.py).

Root ODCS `ddk.rowIdentity` and project alternate keys retain separate ordered
uniqueness obligations. Both catalog identity derivation and managed field-rule
coverage use the same row-identity parser. A project key cannot hide a malformed,
repeated or missing-field ODCS row identity, and evidence for one key cannot
qualify a different key.

The supported DocSpec ordered-export interpretation can establish `key_unique` when the complete explicit sort tuple equals the authored ordered top-level key, every field appears in the sealed export, and the original settings, retained settings and native runtime identity agree. A larger sort tuple containing a hidden source occurrence cannot establish uniqueness of its visible subset. Nested or virtual keys and unsupported native semantics remain unknown. Export uniqueness does not establish nonnull values or replace native policy acceptance.

Public assembly requires an explicit identifier grant for the selected native-rule profile, just as for a relationship profile. Source locations follow the evidence disclosure policy. Generator identity and the native evaluator remain distinct in provenance.

The [dev6 record](archive/local-releases.md#010-dev6-catalog-api) covers the first installed qualification of these APIs. Each application still qualifies its own generators and native workflow.

Static relationship support and executed data checks answer different questions. A native invariant does not make an unsupported comparison rule interpretable. Missing rule support and missing candidate evidence remain separate incomplete results.
