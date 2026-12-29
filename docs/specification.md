# Data Design Kit 0.1 — Engineering Specification

**Independent Editor's Draft — November 5, 2026**

| Document property | Value |
| --- | --- |
| Short name | DDK |
| Specification version | 0.1 |
| Document status | Independent draft; local implementation qualification is recorded separately |
| Normative artifacts | This document, the versioned schemas, and the normative adapter requirements explicitly linked here |
| Implementation roadmap | [Implementation plan](implementation-plan.md) |
| Public-source evidence | [References](references.md) |
| Original-material license | Apache-2.0 |

## Abstract

Data Design Kit (DDK) connects maintained data product and dataset definitions to native records of what projects captured, ran, checked, and made available. It generates a catalog that helps people and agents discover datasets, choose exact versions, use the correct keys and access methods, and understand what the available evidence supports.

DDK reads transformations rather than authoring them: project SQL runs as DocSpec job steps, and DDK binds their declared inputs, run records and checks to exact versions ([DDK-CONF-005](#DDK-CONF-005)). The earlier interface, design-graph and change-impact checks remain available but frozen. Its first product release combines ODPS product definitions, ODCS dataset definitions, JSON Schema parameters, DCAT 3 discovery, OpenLineage design and run events, and a tested Substrait execution path. Data checks link results to exact inputs, outputs, and rules.

## Status of this document

This is a new engineering proposal. It follows the organization and conformance discipline of W3C technical reports but is not a W3C publication. It carries no W3C, Bitol, or Apache endorsement. No runtime behavior is implemented by publishing this draft.

The [local release record](archive/local-releases.md#010-dev2-november-6) identifies an independently implemented prerelease and the exact profile claims supported by its executed evidence. This document remains a draft.

Examples and conformance expectations were written independently for this project. Public upstream artifacts retain their own provenance. See [PROVENANCE.md](../PROVENANCE.md).

This draft defines the catalog and checker profiles, document shapes, and release evidence needed for implementation. The Substrait producer and consumer combination must be qualified by executing a saved plan. A standalone validator and any additional engine have separate qualification requirements.

## Table of contents

1. [Purpose and boundaries](#purpose)
2. [Conformance](#conformance)
3. [Terms and data model](#model)
4. [Document syntax](#syntax)
5. [Projects and reference resolution](#resolution)
6. [Component interfaces and arguments](#interfaces)
7. [Dataset compatibility](#datasets)
8. [Design graphs and outputs](#graphs)
9. [Project policies and shared definitions](#policies)
10. [Core checking algorithm](#checking)
11. [Change impact](#impact)
12. [Locks and reproducibility](#locks)
13. [Results and diagnostics](#results)
14. [Command-line behavior](#cli)
15. [Integration profiles](#integrations)
16. [Security, privacy, and resource limits](#security)
17. [Versioning and extensibility](#versioning)
18. [Conformance evidence](#evidence)
19. [Data product catalogs](#catalog)
20. [References](#references)

<a id="purpose"></a>
## 1. Purpose and boundaries

### 1.1 Intended users and outcomes (informative)

Consumers use the catalog to find data by purpose, understand row meaning and coverage, choose a supported version and access method, and use documented relationships and query examples. A maintainer can trace a result to its inputs and identify known consumers and required checks affected by a proposed change.

The same maintained definitions supply the checker, catalogs, dictionaries, and consumer metadata. Projects can adopt an existing authoritative definition through an adapter before changing where they author it. Catalog files and compatibility outputs are generated from that owner. Native records supply capture, execution, version, and publication facts. Projects can describe retained originals, faithful source records, derived datasets, and application datasets using their own storage and publication arrangements.

### 1.2 Ownership of existing standards (informative)

ODPS describes the product and its ports. ODCS describes dataset meaning, schema, and requirements. JSON Schema validates structured parameters. DCAT 3 describes discovery, versions, and access. OpenLineage exchanges declared job dependencies and actual run observations. Substrait represents supported executable plans. DDK connects these artifacts and adds bounded reference, compatibility, impact, and evidence checks.

The initial execution path uses DocSpec for SQL and saved Substrait plans through its DataFusion context. The integration plan retains Data Contract CLI for ODCS checks, Frictionless for structured files, dlt for ingestion, and pytest for independently authored fixtures. Each adapter qualifies its supported operations and version combination separately.

Project code owns acquisition, parsing, domain rules, and transformations; [DDK-CONF-005](#DDK-CONF-005) makes this boundary normative. The execution system owns computation, recovery, and native protection. Publication owners supply release membership and selection. DDK links their records and evaluates the requirements for a stated purpose. DocSpec is team-owned and unreleased. The plan identifies the API and runtime capabilities it needs to add.

### 1.3 Deployment boundary (informative)

The initial catalog is a set of generated files and existing consumer formats. Projects retain their native storage and publishers. Cross-project checks cover explicitly loaded definitions and records. The offline checker uses document metadata, and execution adapters operate through explicit requests.

<a id="conformance"></a>
## 2. Conformance

### 2.1 Normative language

The uppercase terms defined by BCP 14, including **MUST**, **MUST NOT**, **SHOULD**, and **MAY**, have their RFC 2119 and RFC 8174 meanings. Lowercase uses carry their ordinary meaning. Sections marked informative, examples, rationale, architecture decisions, and the implementation plan are non-normative. Numbered requirements with `DDK-` identifiers and the versioned format schemas are normative.

<a id="DDK-CONF-001"></a>
### DDK-CONF-001 — Product classes and claims

A conforming product MUST identify its specification version and claimed product classes: **document producer**, **core checker**, **impact analyzer**, **catalog producer**, **adapter**, or **report consumer**. An implementation MUST claim each optional profile separately and MUST identify the tested dependency versions. Support for one profile MUST NOT imply support for another.

<a id="DDK-CONF-002"></a>
### DDK-CONF-002 — Required profiles

`core` is mandatory for a core checker. Command-selected active profiles are `impact`, `catalog`, `catalog.dcat`, `catalog.definitions`, `catalog.definitions-only`, `catalog.graph`, `catalog.jobs`, `catalog.recipes`, `catalog.rml`, `lineage.openlineage`, `odcs-cli`, `plan.docspec-sql`, `execute.docspec-job`, and `runtime.docspec-managed`. The `catalog` profile includes ODPS resolution and the checks in Section 19. Saved Substrait production and consumption qualify through `plan.docspec-sql` and `execute.docspec-job` via DocSpec job runs ([DDK-CATALOG-012](#DDK-CATALOG-012)). The first product release has a separate profile requirement in [DDK-VERSION-003](#DDK-VERSION-003).

`core` operates on local declarations and a local schema registry. A checker MUST complete it without selecting an execution engine, importing implementation modules, contacting databases, reading production rows, or using network access. `catalog` MUST support local generation from explicit metadata inputs without opening the data payloads they describe.

<a id="DDK-CONF-003"></a>
### DDK-CONF-003 — Partial support

A checker MUST enumerate the checks requested by the project and command. An unsupported, indeterminate, or unavailable required check MUST produce `unknown` or `not_run` and MUST prevent an overall `passed` decision. Partial ODCS interpretation MUST be reported as a DDK compatibility limit rather than as invalid ODCS.

<a id="DDK-CONF-004"></a>
### DDK-CONF-004 — Normative artifacts and conflicts

The schemas in `schemas/0.1/` define DDK document shapes. This specification defines semantics and algorithms. The pinned ODCS, ODPS, and OpenLineage schemas define the upstream document and event shapes used by their profiles. An unresolved contradiction between these artifacts MUST block a conformance claim for the affected requirement. Implementers MUST report the contradiction rather than selecting a permissive interpretation silently.

<a id="DDK-CONF-005"></a>
### DDK-CONF-005 — Product boundary

DDK is an evidence-bound catalog: it resolves ODCS and ODPS definitions to exact versions and reports their origin, disclosure and check evidence, keeping `unknown` and `not_run` explicit. Project code owns transformations as SQL files that run as DocSpec job steps. DDK reads their declarations, job definitions and run records; it does not author transformations, except the JobSpec that [DDK-CATALOG-016](#DDK-CATALOG-016) writes from a contract's own SQL. Definition, policy, reference, result and run checks MUST NOT require a component, design, binding or fixture: [DDK-CATALOG-005](#DDK-CATALOG-005) binds each run to a DocSpec job declaration under [DDK-CATALOG-012](#DDK-CATALOG-012).

Effective with the greenfield cutover ([ADR-015](architecture-decisions.md#adr-015--keep-ddk-to-the-evidence-bound-catalog)), the superseded framework surface is **archived** under `conformance/archive/`: Sections 6 and 8, `DDK-CALL-001` through `DDK-CALL-007`, `DDK-DATA-001` through `DDK-DATA-005`, `DDK-GRAPH-001` through `DDK-GRAPH-004`, `DDK-IMPACT-003`, `DDK-ADAPTER-004`, `DDK-ADAPTER-006`, `DDK-ADAPTER-007`, `DDK-ADAPTER-009`, `DDK-ADAPTER-010`, retired document kinds (`component`, `design`, `bundle`, `bindings`, `fixture`), dropped CLI subcommands (`build`, `test`, `lock`, `files`, `stage`, `quality`), and retired profiles (`files.frictionless`, `ingest.dlt`, `plan.datafusion`, `plan.substrait-validator`, `test.fixtures`, `test.portability`). Removed CLI subcommands MUST fail cleanly as unsupported usage (`CLI-USAGE` / exit `64`), and retired artifact kinds MUST be rejected by document and schema validation (`DOC-SCHEMA` / `DOC-KIND-UNSUPPORTED`). Saved Substrait production and consumption ([DDK-ADAPTER-005](#DDK-ADAPTER-005)) remain active through `plan.docspec-sql`, `execute.docspec-job`, and `DDK-CATALOG-012`.

<a id="model"></a>
## 3. Terms and data model

| Term | Meaning |
| --- | --- |
| Project | An explicitly enumerated set of artifacts, imported projects, and requested checks. |
| Artifact | A registered dataset, ODPS product, property definition, policy, or DocSpec job document (`kind: dataset`, `definition`, `policy`, `product`, `job`). |
| Dataset definition | One selected schema object from an ODCS document. |
| Dataset identity | A stable catalog identifier shared by revisions of the same logical dataset. |
| Data product | An ODPS definition with named ports linked to dataset definitions. |
| Dataset version | An exact native reference to data associated with a specific dataset definition. |
| Representation | A file set, table, or service through which a dataset version can be read. |
| Release | A publisher-owned composition of exact dataset versions. |
| Selection | An authority's choice of a release for a named consumer purpose. |
| Component | A versioned reader or transformation interface, optionally linked to implementation material. |
| Design | Calls to components, source datasets, parameter declarations, and named exports. |
| Port | A named component input or output associated with a dataset definition. |
| Declared evidence | A checked relationship among authored declarations; actual data and implementations remain assumptions. |
| Inferred evidence | A property derived by a compiler, planner, or supported static algorithm. |
| Executed evidence | A property observed by running a test or examining actual data. |
| Binding | An explicit association between a logical input and a fixture, file set, or immutable runtime-native version. |
| Bounded job | Explicit execution that reports observed outputs and partial failure, without implying durable recovery. |
| Managed operation | Runtime-owned work with a stable operation identity, retained phases, reconciliation, and guarded selection for a supported operation/backend pair. |
| Candidate | An exact retained result prepared by a runtime but not necessarily selected for consumers. |
| Qualification | Evidence that identified rules were evaluated against an exact candidate; runtime acceptance is separate from report validity. |
| Effective definition | The result of applying the documented ODCS definition-resolution rules. |
| Check instance | One named question about a particular artifact, call, rule, or output. |
| Lock | An inventory of exact input bytes, tool versions, and transitive references used for a run. |

<a id="DDK-MODEL-001"></a>
### DDK-MODEL-001 — Identity and aliases

Every DDK document MUST have `specVersion`, `kind`, `id`, and `version`. `id` MUST be an absolute URI used as an identifier, without implicit dereferencing. `version` MUST be a Semantic Versioning 2.0 version. Artifact aliases are project-local names; identity comparisons MUST use the document identity and version rather than an alias. For a dataset definition, identity also includes the selected ODCS schema object's stable ID, or its exact name when no stable ID exists. Catalog identity and native data version follow DDK-CATALOG-003.

Artifact, namespace, source, and step aliases use the restricted alias grammar. Named component ports and JSON Schema parameter properties may use any nonempty string and remain case-sensitive; they are not restricted to filesystem-style aliases.

<a id="DDK-MODEL-002"></a>
### DDK-MODEL-002 — Evidence does not escalate implicitly

A checker MUST preserve the evidence level attached to a claim. A component's promised output MUST remain declared evidence until an independent plan inference or execution supplies stronger evidence. A valid interface declaration MUST NOT be reported as proof that an implementation accepts its arguments or produces its promised rows.

<a id="DDK-ARCH-001"></a>
### DDK-ARCH-001 — Domain and injection boundary

The domain MUST own interfaces, declared datasets, dependency relationships, compatibility rules, policies, and check results without depending on external implementation types or packages. Standard concepts MAY remain in its model. Application use cases MUST receive external services through explicit dependency injection. The composition root MUST select concrete adapters; installation MUST NOT enable an adapter or change existing behavior. Document loading, CLI transport, native tools, and execution services MUST remain outside the domain. Interfaces MUST serve a concrete use case; this requirement does not require a generic plugin framework or empty layers.

<a id="syntax"></a>
## 4. Document syntax

<a id="DDK-SYNTAX-001"></a>
### DDK-SYNTAX-001 — JSON and YAML

A producer MUST support JSON documents conforming to RFC 8259. A checker MUST support JSON and MAY also support YAML 1.2. Supported YAML MUST map to the JSON data model. Duplicate mapping keys, merge keys, aliases, custom tags, non-string object keys, non-finite numbers, and implicit date objects MUST be rejected. YAML support MUST preserve JSON boolean and number meanings. UTF-8 decoding errors are document failures.

<a id="DDK-SYNTAX-002"></a>
### DDK-SYNTAX-002 — Schema validation and locations

A checker MUST validate DDK documents against the matching Draft 2020-12 schemas and ODCS documents against their declared supported dialect. This draft's ODCS profile accepts `apiVersion: v3.2.0` and validates against the pinned ODCS 3.2.0 schema at GitHub revision `448f7b93329ece7827897d7dd51e827a3e279460`, whose own dialect is Draft 2019-09. The revision is part of the profile and lock, not inferred from `apiVersion`. It MUST retain source locations at least as a path and RFC 6901 JSON Pointer. Line and column locations, when emitted, MUST be one-based.

<a id="DDK-SYNTAX-003"></a>
### DDK-SYNTAX-003 — Keywords and literals

Unknown DDK structural properties MUST be rejected except within the explicit `extensions` object. User-authored JSON Schema values, JSON literals, ODCS custom properties, and adapter-owned configurations retain the extension rules of their respective standards. A checker MUST distinguish an unrecognized required extension from an optional annotation. JSON Schema `default` is an annotation and MUST NOT insert argument values.

<a id="DDK-SYNTAX-004"></a>
### DDK-SYNTAX-004 — Value comparison

Object-member ordering is insignificant; array ordering is significant unless a rule explicitly states otherwise. Field and alias names are case-sensitive. A checker MUST distinguish booleans from numbers and MUST compare numeric bounds without introducing binary floating-point rounding errors. It MUST preserve original bytes separately for hashing. String identifiers MUST NOT be case-folded or Unicode-normalized implicitly.

<a id="resolution"></a>
## 5. Projects and reference resolution

### 5.1 Project document

The project schema is [project.schema.json](../schemas/0.1/project.schema.json). `artifacts` maps aliases to `{kind, path}` entries. Dataset entries also specify `object` and may specify `catalogId`, `role`, `layer`, and `origin` (DDK-CATALOG-003). A `product` entry names an ODPS document. `imports` maps namespace aliases to other projects. An aggregator project has no artifacts of its own and imports at least one project; a project with neither is invalid. `requiredChecks` lists check groups that gate the result. An optional `catalog` section supplies the catalog identifier and any port bindings, relationship extensions, and query examples. The [commerce project](../examples/commerce/project.ddk.json) illustrates both design checking and catalog inputs.

<a id="DDK-REF-001"></a>
### DDK-REF-001 — Paths and namespaces

A document-relative path MUST resolve from the directory containing that document. Each artifact reference MUST resolve in its declaring project's namespace. A reference beginning with `/` is root-relative; other references are relative to the declaring namespace. `/` separates namespace segments, and each segment follows the alias grammar in the common schema. Parent traversal in artifact aliases is forbidden. Ordinary file paths may use `..` only when their resolved real paths remain inside the explicitly permitted project roots.

<a id="DDK-REF-002"></a>
### DDK-REF-002 — Import traversal

A checker MUST visit the root project and its imports breadth-first over sorted import aliases and load each project file once, at its first occurrence. That occurrence is the shortest import path from the root; ties go to the namespace whose segments sort first. To choose the namespace explicitly, import the project from the root under that alias. Every later path to the same file MUST become an alias of that canonical namespace: references written through it resolve to the canonical artifacts, and the project's artifacts, relationships, and catalog records load once. The report MUST record the import aliases. A checker MUST reject an import cycle, including one reached only through aliases, a duplicate fully qualified alias, conflicting bytes for the same identity and version, and the same project identity and version loaded from another file, whose relative paths could resolve differently. Reuse of the same source document through different aliases is permitted when its bytes and selected dataset object agree. Symlink targets MUST be checked against the same root boundary as ordinary paths.

<a id="DDK-REF-003"></a>
### DDK-REF-003 — Dataset selection

A dataset entry's `object` MUST match an ODCS schema object's stable `id` first, then its exact `name` only when no ID match exists. Zero or multiple matches MUST fail resolution. A checker MUST validate the entire ODCS document, while recording which object was selected. Duplicate object or property IDs and duplicate property names within an interpreted object MUST be reported even when upstream schema validation permits them.

<a id="DDK-REF-004"></a>
### DDK-REF-004 — Shared property definitions

A checker MUST preserve the resolution and override precedence documented by the selected ODCS definition resolver. For the initial `odcs-cli` integration, inline property values win over inherited values. Every followed local definition and fragment MUST enter the lock and reference graph. An unresolved or cyclic required definition MUST fail its reference check. A link of a resolvable type that the selected resolver would fetch — a URL with a host or a non-file scheme, or a fragment-less path without a definition-file suffix — is a documentation reference: the checker MUST NOT follow it or report it as unresolved. A document opts its remote links into resolution with the root `customProperties` entry `{vendor: ddk, property: inlineReferences, value: true}`. Data Contract CLI fetches such links only with inline references enabled; the `odcs-cli` adapter disables them ([references](references.md#data-contract-cli-inline-references)). Such a definition requires unavailable remote resolution and MUST remain `unknown`; the checker MUST NOT substitute an empty definition.

<a id="DDK-REF-005"></a>
### DDK-REF-005 — Complete and bounded scope

The report MUST enumerate loaded project namespaces, selected artifacts, followed references, and requested selection filters. An impact analyzer MUST restrict claims to that inventory. A checker MUST NOT infer that all consumers in an organization were checked merely because a repository or package was scanned.

### 5.2 Resolution example (informative)

A root project imports `shared/project.ddk.json` as `shared`. A design in the root refers to `shared/read-orders`. A component defined inside that imported project refers to its local `orders` dataset. That reference resolves to `shared/orders`; it does not bind to the root project's `orders` alias. `/orders` would explicitly select the latter.

<a id="interfaces"></a>
## 6. Component interfaces and arguments

*Archived under [DDK-CONF-005](#DDK-CONF-005); preserved in `conformance/archive/` for historical record.*

### 6.1 Component document

The archived component schema is preserved at [conformance/archive/schemas/0.1/component.schema.json](../conformance/archive/schemas/0.1/component.schema.json). `role` was `reader` or `transform`. `parameters` contained a JSON Schema object. `inputs` and `outputs` mapped named ports to dataset references.

<a id="DDK-CALL-001"></a>
### DDK-CALL-001 — Interface-only components

A core checker MUST accept a valid component without an implementation. It MUST resolve its dataset references and validate its parameter schema without importing or executing implementation code. Every component MUST declare at least one output. Reader and transformation roles MUST use the same call-checking rules.

<a id="DDK-CALL-002"></a>
### DDK-CALL-002 — Named inputs

A call MUST provide every non-optional named input, MUST NOT provide undeclared input names, and MUST reference an existing design source or step output. For each supplied input, the checker MUST compare the available declared dataset with the port's required dataset using Section 7. Optionality concerns whether a port is supplied, not whether its field values may be null.

<a id="DDK-CALL-003"></a>
### DDK-CALL-003 — Tagged arguments

Each argument value MUST be exactly one of `{ "literal": <JSON value> }` or `{ "parameter": "<design parameter name>" }`. Literal objects MUST remain ordinary data and MUST NOT be searched for executable expressions or parameter markers. Missing and unexpected arguments MUST follow the component's JSON Schema `required` and `additionalProperties` rules. An absent argument is distinct from an explicit `null`.

<a id="DDK-CALL-004"></a>
### DDK-CALL-004 — Literal validation

A checker MUST validate each complete literal argument object against the declared parameter schema using the supported JSON Schema dialect. It MUST validate schema syntax before validating instances. Component parameter schemas MUST explicitly declare `type: object`, `properties`, and `additionalProperties: false`; required names MUST exist in `properties`. Schema defaults MUST NOT satisfy missing required arguments.

<a id="DDK-CALL-005"></a>
### DDK-CALL-005 — Symbolic parameter compatibility

A design-parameter reference MUST resolve to a declared parameter. For schemas restricted to primitive `type`, `enum`, `const`, inclusive/exclusive numeric bounds, and nonnegative string or array length bounds, a checker MUST determine whether the source's admitted values are a subset of the target's admitted values. Boolean values are never numeric. Source `integer` may satisfy target `number`, subject to bounds. Unsupported keywords that affect this proof, cross-property conditions, or unresolved references MUST yield `unknown` unless a documented sound extension proves the relation. A disproved relationship MUST fail; a supported relationship MUST pass.

<a id="DDK-CALL-006"></a>
### DDK-CALL-006 — Correlated arguments

When all arguments are literal, the complete parameter object MUST be checked, including supported cross-property constraints. When symbolic arguments occur and whole-object constraints could affect validity, the checker MUST return `unknown` for that whole-object check unless it proves validity or invalidity. Per-argument success MUST NOT erase the whole-object result.

<a id="DDK-CALL-007"></a>
### DDK-CALL-007 — Implementation meaning and runtime placement

An optional `implementation` MUST identify its artifact using `path` or `entrypoint`, its `format`, and a versioned `semantics` profile. SQL MUST also identify its `dialect`. A semantic profile MUST define the applicable function behavior, type mappings, overflow, null, collation, and temporal rules, or mark unsupported facets explicitly. Connection settings, runtime adapter selection, execution mode, and operational limits MUST be supplied separately in bindings or caller configuration. Credentials MUST use the explicit runtime mechanism in DDK-SAFE-002. A runtime endpoint change alone MUST NOT redefine a component; unproven or changed execution semantics MUST prevent reuse under the previous computation identity. Core checks MUST validate the declaration without loading the profile's implementation.

<a id="datasets"></a>
## 7. Dataset compatibility

*DDK-DATA-001 through DDK-DATA-005 are frozen under [DDK-CONF-005](#DDK-CONF-005): they serve design steps and exports and change impact. Recipe outputs are compared by DDK-CATALOG-011.*

### 7.1 Initial tabular profile

DDK 0.1 interprets flat ODCS objects with named scalar properties. ODCS remains capable of richer structures. Nested objects, arrays, maps, vectors, omitted logical types, and unsupported type options can be valid ODCS while requiring an `unknown` DDK compatibility result.

<a id="DDK-DATA-001"></a>
### DDK-DATA-001 — Direction of comparison

Compatibility asks whether values and fields promised by an available dataset satisfy the requirements of a consumer. Every property listed by the consumer is a required column in this tabular profile. ODCS property `required` concerns null values and MUST NOT be interpreted as permission to omit the column. Component inputs allow additional available fields by default; design exports forbid them by default. Explicit settings MUST override these defaults and be included in evidence.

<a id="DDK-DATA-002"></a>
### DDK-DATA-002 — Supported field relations

A checker MUST compare exact field names, logical scalar types, nullability, and declared enums. Available logical types MUST match required types, except `integer` may satisfy logical `number` when other supported restrictions permit it. Available nullable values cannot satisfy a required non-null field. Available enum values MUST be a subset of required enum values when the consumer restricts them. A missing available enum supplies no such restriction. ODCS enum entries MUST be compared using their `value`, not their label. These checks establish relationships among declarations only.

<a id="DDK-DATA-003"></a>
### DDK-DATA-003 — Unknown restrictions and physical types

Any consumer restriction that the checker cannot interpret MUST yield `unknown` unless independently disproved. Physical types, decimal precision and scale, integer widths, timestamps, time zones, and engine-specific coercions MUST be handled only by a versioned mapping profile with stated rules. The checker MUST NOT assume that logical `number` means a particular floating-point or decimal representation. Missing information MUST NOT be replaced with an engine default silently.

<a id="DDK-DATA-004"></a>
### DDK-DATA-004 — Defaults and claims

For this comparison only, omitted ODCS `required` means nullable, following the pinned standard's default. Omitted `unique` supplies no uniqueness guarantee. Declared uniqueness, keys, and row identity MUST be recorded as assumptions until actual-data checks establish them for a particular snapshot. Column compatibility MUST NOT be reported as proof of join cardinality, correct aggregation, uniqueness, or business meaning.

<a id="DDK-DATA-005"></a>
### DDK-DATA-005 — Aggregating field decisions

A dataset comparison MUST fail when any field relation is disproved or forbidden extra fields exist. Otherwise it MUST be `unknown` when any applicable relation is indeterminate, and `passed` when all applicable relations are established. Field ordering is irrelevant to declared compatibility but MUST be preserved when mapping to positional execution formats. A checker MUST report the complete mapping rather than relying on coincidental column order.

<a id="graphs"></a>
## 8. Design graphs and outputs

*Archived under [DDK-CONF-005](#DDK-CONF-005).* The archived design schema is preserved at [conformance/archive/schemas/0.1/design.schema.json](../conformance/archive/schemas/0.1/design.schema.json). Transformations now execute as declared `job` productions under [DDK-CATALOG-012](#DDK-CATALOG-012).

<a id="DDK-GRAPH-001"></a>
### DDK-GRAPH-001 — Reference and cycle checks

Every step component, source, output port, and export origin MUST resolve. The checker MUST construct an edge from each producing step to each consuming step and MUST reject a cycle, including a self-cycle. Step maps provide unique names by construction; duplicate keys MUST already have failed parsing. Topological scheduling MUST choose lexicographically smallest ready names to produce deterministic order.

<a id="DDK-GRAPH-002"></a>
### DDK-GRAPH-002 — Multiple outputs

A design MUST declare at least one named export. Each export MUST specify an origin and an expected dataset. A checker MUST compare every export separately. Multiple sinks, multiple component outputs, and direct exports of sources are permitted. An unconnected step SHOULD produce a warning; it MUST NOT cause the checker to guess which output a user intended.

<a id="DDK-GRAPH-003"></a>
### DDK-GRAPH-003 — Declared and inferred outputs

Core export checks MUST use the origin component's declared output or the source's declared dataset. Inferred output checks MUST run as separate instances under a plan profile. Missing implementations or unsupported inference MUST remain visible as `not_run` or `unknown` for those plan checks. The core checker MUST NOT recognize operation names and invent output columns using private transformation rules.

<a id="DDK-GRAPH-004"></a>
### DDK-GRAPH-004 — Determinate failures and dependent checks

A failed reference or cycle check MUST block checks that require that relationship. Blocked dependent checks MUST be `not_run` with an explicit dependency reason. Independent artifacts and check instances SHOULD continue so that one run can report several actionable problems. A checker MUST preserve the original failure even when later checks are blocked.

<a id="policies"></a>
## 9. Project policies and shared definitions

The policy schema is [policy.schema.json](../schemas/0.1/policy.schema.json). A policy document contains stable rule IDs and typed rule configurations. Core rules are `fields-exist`, `row-identity`, `quality-fields`, `vocabulary`, `layer-order`, `view-sources`, `prose-no-decaying-facts`, `status` (`status-vocabulary`), and `number-meaning`. Adapter coverage is requested through explicit check groups and adapter capabilities rather than a handwritten mapping-completeness list.

An extension rule uses an absolute URI as its `check` value and places its arguments in `configuration`. A core checker can therefore parse an unrecognized rule and report unknown coverage without accepting arbitrary structural keys.

<a id="DDK-POLICY-001"></a>
### DDK-POLICY-001 — Explicit rules

A checker MUST validate each policy's rule shape, resolve its targets, and emit a separate result for each rule. Rule IDs MUST be unique within a policy. An unsupported required rule MUST be `unknown`. Optional extensions MUST be preserved as metadata but MUST NOT be credited as evaluated controls.

<a id="DDK-POLICY-002"></a>
### DDK-POLICY-002 — Fields and row identity

`fields-exist` MUST check exact names in the selected dataset. `row-identity` MUST read the selected ODCS object's declared row identity: its `customProperties` entry with `vendor: ddk` and `property: rowIdentity` when present, otherwise its ODCS `primaryKey` properties in `primaryKeyPosition` order. The annotation's value MUST be a nonempty array of unique existing field names, and a composite primary key MUST have distinct positive positions. A missing identity, a malformed or repeated annotation, and absent fields MUST fail. Success establishes declaration consistency only, not uniqueness of rows.

<a id="DDK-POLICY-003"></a>
### DDK-POLICY-003 — Quality field dependencies

`quality-fields` MUST visit object-level and property-level ODCS quality rules in the selected object. Property-level rules implicitly depend on their containing property. Additional declared dependencies use `customProperties` with `vendor: ddk`, `property: fieldDependencies`, and a unique array of field names. The checker MUST reject missing referenced fields. For SQL or custom rules with no complete dependency declaration, the dependency-completeness instance MUST be `unknown`; parsing SQL is not a core requirement. Presence of SQL text MUST NOT imply SQL correctness or execution.

<a id="DDK-POLICY-004"></a>
### DDK-POLICY-004 — Vocabulary rules

`vocabulary` MUST resolve its target artifact and RFC 6901 pointer, then compare its selected JSON value with `allowed`. When `each` is true, the selected value MUST be an array and every element MUST be allowed. A missing pointer, wrong selected shape, or disallowed value MUST fail. A checker MUST distinguish this explicit project policy from the upstream standard's own allowed values.

<a id="DDK-POLICY-005"></a>
### DDK-POLICY-005 — Shared-definition use and overrides

A checker MUST inventory references to registered shared property definitions and SHOULD warn about definitions with no loaded consumers. Definitions containing quality arrays MUST be included in this inventory. Resolution MUST record which values are inherited and which are overridden. Core MUST report that override precedence was applied, without asserting that an override preserves every inherited restriction. An impact check requesting non-weakening MUST use the supported subset relation and return `unknown` for unsupported relationships.

A `concept-joins` rule sets the severity of DDK-CATALOG-004's concept-join check, `warning` or `error`, for the relationships its own project declares, and MAY list definition pairs that are compatible in them. Core checks that each listed definition is registered; in a layered map whose shared definitions are registered at the root aggregator project, a child layer's rule references them with root-prefixed aliases such as `"/person-id"` (or imports a shared definitions project).

<a id="DDK-POLICY-006"></a>
### DDK-POLICY-006 — Layer order

A `layer-order` rule lists layers from lowest to highest; each names loaded project namespaces, resolved like artifact references and through import aliases. An artifact belongs to the layer of its longest matching namespace. The rule checks declared dependencies: each resolved product port against its product, each relationship target against its source dataset, each recipe input against the recipe's declaring namespace, and each component input, job input, or design source against its production. A dependency that points to a higher layer MUST fail. A dependency with an endpoint outside every layer, or one that does not resolve, MUST make the rule `unknown`. Repeated layer names, namespaces assigned to two layers, and namespaces that are not loaded MUST fail. External relationship endpoints are outside the rule. Success establishes declared direction only, not observed data flow.

<a id="DDK-POLICY-007"></a>
### DDK-POLICY-007 — View sources

ODCS `transformSourceObjects` names upstream objects in general. A `view-sources` rule declares a narrower project convention for the datasets it selects, by `datasets` or by loaded `namespaces`: there, a property with `transformSourceObjects` is a view over stored properties of the same object. It MUST also have `transformLogic`, and every name it lists MUST be a top-level property of the same object that has no `transformSourceObjects`. A namespace that is not loaded MUST fail; a selected dataset without an effective definition MUST leave the rule `not_run`. Success establishes declaration consistency only, not that the logic computes the property.

<a id="DDK-POLICY-008"></a>
### DDK-POLICY-008 — No decaying snapshot facts in prose

A `prose-no-decaying-facts` rule checks descriptive prose across registered ODCS dataset contracts and ODPS product definitions (or the subset selected by `artifacts`) for volatile snapshot claims that decay across releases: row, record, file, shard, or byte counts, 64-character hexadecimal SHA-256 digests, and "as of" / "updated on" snapshot dates (`POLICY-PROSE-DECAYING-FACT`). Such facts belong in version-bound `representations`, `versions.dates`, `versions.coverage`, or `relationships.joinMetrics` rather than authored contract prose. Each rule sets `severity` (`error` by default, or `warning`); `error` fails the rule while `warning` records diagnostics without failing. Explicit `exceptions` (`{artifact, pointer, reason}`) exempt exact artifact and RFC 6901 JSON Pointer pairs with an auditable rationale; an exception naming an unregistered artifact MUST fail (`REF-ARTIFACT-MISSING`).

<a id="DDK-POLICY-009"></a>
### DDK-POLICY-009 — Pinned status vocabulary

A `status` (or `status-vocabulary`) rule checks that registered ODCS dataset contracts and ODPS product definitions (or the subset selected by `artifacts`, `dataset`, or `artifact`) declare lifecycle statuses drawn from the pinned vocabulary: `proposed`, `draft`, `active`, `deprecated`, and `retired` (or an explicit `allowed` subset). Pinned statuses have defined meanings: `proposed` for envisioned or design-review assets with no contract commitment; `draft` for active development not intended for operational production use; `active` for assets available and supported for production use under their declared contract or interface; `deprecated` for assets planned for retirement and supported only for transition; and `retired` for decommissioned assets not for new dependencies. Without enforcement, custom and absent publisher statuses MUST remain preserved and distinguishable on catalog records. Under enforcement, an unsupported status value MUST fail (`POLICY-STATUS-UNSUPPORTED`). When `allowAbsent` is false (default true), an absent status MUST fail (`POLICY-STATUS-ABSENT`). Declaring `active` status alone MUST NOT establish data availability, current selection, quality acceptance, or publication authority.

<a id="DDK-POLICY-010"></a>
### DDK-POLICY-010 — Meaning of numbers

A column MAY say what its numbers mean in one custom property, `vendor: ddk`, `property: meaning`, with these fields:

- `unit`: what is counted or measured, such as `ballots`. A `share` runs from 0 to 1.
- `zero` and `blank`: what each one says, such as "The county rejected none" and "The county did not answer". `zero: "never"` says that a zero is a mistake.
- `years`: `{"column", "values"}`, the table's year column and every year in which this column has values.

A `number-meaning` rule checks each `integer` or `number` column that is not part of the row identity, in every dataset or in those listed in `datasets`. It MUST fail (`POLICY-NUMBER-MEANING`) for a column with no meaning, no `unit`, no `zero` unless its bounds exclude zero, or no `blank` unless it is `required`; for a `share` without a minimum of 0 and a maximum of 1; and for `years` that name no whole-number column. `severity` is `error` by default, or `warning`. The rule reads declarations only. It cannot tell whether the words are true.

`zero: "never"` and `years` are also contract rules. Wherever DDK lowers a contract's rules to SQL, it MUST count zeros that should not exist, values outside the listed years, and listed years with no value at all.

### 9.1 Extension ownership (informative)

The `ddk` custom-property vendor identifier in this draft is a proposal for this project's annotations: `rowIdentity`, `fieldDependencies`, `inlineReferences`, `meaning`, and `semantics`. It is not an ODCS standard feature. Existing ODCS extensions keep their original ownership. A future CUE adapter can add policy evaluation without requiring all authors to write CUE or altering the core declarations.

<a id="checking"></a>
## 10. Core checking algorithm

<a id="DDK-CHECK-001"></a>
### DDK-CHECK-001 — Processing order

A core checker MUST perform these stages in order, while continuing independent work after known failures:

1. Parse the command and identify requested profiles and permitted roots.
2. Parse project documents, check their schemas, and traverse imports.
3. Parse registered artifacts, validate document shapes, and index identities.
4. Resolve local ODCS references and record effective values and provenance.
5. Build artifact and step dependency graphs; detect unresolved references and cycles.
6. Validate component parameter schemas, literal calls, symbolic calls, and named ports.
7. Compare declared input datasets and every design export.
8. Evaluate explicit project policies and shared-definition usage.
9. Add requested optional-profile instances, including unavailable capabilities.
10. Compute the overall decision from check outcomes and write the report.

A stage MUST NOT consume an invalid prerequisite as if it were a valid empty object. Catalog reference resolution and evidence assessment run only for the requested catalog profiles. A relationship used to navigate data MUST NOT enter the execution-step cycle check unless the design also declares a production dependency.

<a id="DDK-CHECK-002"></a>
### DDK-CHECK-002 — Check inventory and selection

The active core groups are `core.documents`, `core.references`, `core.datasets`, and `core.policies`. A root project's `requiredChecks` MUST include those four core groups (`core.graph` and `core.calls` are retired under [DDK-CONF-005](#DDK-CONF-005)). Optional groups are listed in Section 15 and Section 19. A selection filter MUST include transitive prerequisites, MUST report excluded consumers, and MUST NOT be used to claim full-project coverage. An artifact with no applicable policy rules has a completed zero-rule inventory, not fabricated policy successes.

<a id="DDK-CHECK-003"></a>
### DDK-CHECK-003 — Bounded repeated work

Within a run, a checker MUST parse each distinct real-path and byte-digest combination once and SHOULD reuse validated effective definitions and compatibility results. Cache keys MUST include relevant schemas, resolver rules, profiles, and adapter versions. A changed dependency MUST invalidate dependent results. Reference and graph analysis MUST operate on indexed relationships rather than repeatedly scanning all documents for each consumer.

### 10.1 Expected algorithmic cost (informative)

Index construction and graph traversal can be linear in the input size and relationship count. Sorting names and a deterministic ready-node heap add ordering costs. JSON Schema validation and symbolic containment have their own costs; the system makes no blanket linear-time promise for arbitrary schemas. The implementation plan defines measured performance gates instead of asserting unmeasured speed.

<a id="impact"></a>
## 11. Change impact

*Frozen under [DDK-CONF-005](#DDK-CONF-005).*

<a id="DDK-IMPACT-001"></a>
### DDK-IMPACT-001 — Explicit snapshots

An impact analyzer MUST accept an explicit base project and candidate project, each with a resolved inventory. It MUST compare document identities and versions, record content changes, and preserve each snapshot's resolution scope. Changed bytes under the same identity and version MUST produce a version-reuse diagnostic, even when the semantic comparison can continue. Formatting-only changes MAY be classified separately from meaning changes.

<a id="DDK-IMPACT-002"></a>
### DDK-IMPACT-002 — Consumer revalidation

The analyzer MUST find direct and transitive consumers of changed components, dataset definitions, policies, and shared property definitions. It MUST revalidate candidate calls against candidate interfaces and attach dependency paths explaining each impact. Removal of an argument or input name, newly required arguments, changed output ports, and unsupported parameter restrictions MUST be distinguished. A consumer appearing in the impact set does not by itself mean it is broken.

<a id="DDK-IMPACT-003"></a>
### DDK-IMPACT-003 — Compatibility direction

*Archived under [DDK-CONF-005](#DDK-CONF-005).* Dataset and definition change-impact rules (`DDK-IMPACT-001`, `DDK-IMPACT-002`, `DDK-IMPACT-004`, and `DDK-CATALOG-010`) remain active.

<a id="DDK-IMPACT-004"></a>
### DDK-IMPACT-004 — Overrides and scope limits

When non-weakening is requested for a shared definition or override, the analyzer MUST compare effective supported restrictions and identify changed provenance. It MUST report unknown portions rather than assuming that a syntactically valid override is safe. Missing external projects MUST be listed as uncovered scope; automatic organization-wide consumer discovery is outside this profile.

<a id="DDK-IMPACT-005"></a>
### DDK-IMPACT-005 — Table comparison

`ddk compare BASE CANDIDATE` compares two Parquet files that hold one table: the one that readers have, and the one that would replace it. It reads rows, so it MUST run only when a person or a release step asks for it, and never as part of `check`. It changes neither file.

`--group` names columns, such as a state and a year, whose every combination is compared alone. The comparison MUST fail when, beyond the tolerance given for each:

- a group is gone (`IMPACT-DATA-GROUP-LOST`), or its number of rows changed (`IMPACT-DATA-ROWS`);
- a column is gone (`IMPACT-DATA-COLUMN-LOST`) or holds another kind of value (`IMPACT-DATA-TYPE`);
- within a group, a column lost values (`IMPACT-DATA-BLANK`), gained zeros (`IMPACT-DATA-ZERO`), gained values where it had none (`IMPACT-DATA-FILLED`), or moved its average (`IMPACT-DATA-SHIFT`).

Each column in a group reports every one of these, so that accepting one never hides another. A column that lost all its values reports only that. Empty text and NaN count as blank. New groups and new columns are reported and do not fail.

`--key` names the columns that identify a row. Every key MUST be filled and unique in both files (`IMPACT-DATA-KEY`). The comparison then also MUST fail, with no tolerance, for each group with rows that are gone (`IMPACT-DATA-KEY-LOST`) or new (`IMPACT-DATA-KEY-NEW`), and for each column in a group with a changed value (`IMPACT-DATA-CHANGED`). Two floating-point numbers are the same value when they differ by no more than a billionth of the larger, because adding the same values in another order can move the last digits. Whole numbers and decimals are compared exactly. When a key's two types share no type that holds every value, the rows can't be matched, and that is an `IMPACT-DATA-TYPE` finding.

A person MAY accept expected differences in a JSON file: `base` is the SHA-256 of the older file, and each entry in `accept` has a `rule`, a `reason`, and optionally the `column` and `group` it covers. An acceptance MUST NOT apply to another base file, so it ends with the release it was written for. An acceptance that matches nothing MUST be a warning. The report MUST list what was accepted and why, and MUST say when it leaves findings out.

A pass says that the new file is close to the old one. It does not say that either is right.

<a id="locks"></a>
## 12. Locks and reproducibility

*Active under [DDK-CATALOG-007](#DDK-CATALOG-007) for catalog locks (`catalog.lock.json`) and locked core verification; standalone `ddk lock` CLI subcommand is retired under [DDK-CONF-005](#DDK-CONF-005).* The lock schema is [lock.schema.json](../schemas/0.1/lock.schema.json). Locks describe exact inputs; they are not a package registry or a secret store.

<a id="DDK-LOCK-001"></a>
### DDK-LOCK-001 — Byte inventory

A lock MUST record the byte inventory that [DDK-CATALOG-007](#DDK-CATALOG-007) requires of the catalog lock, without its catalog-only inputs, plus the implementation sources used by requested profiles.

<a id="DDK-LOCK-002"></a>
### DDK-LOCK-002 — Locked operation

In `--locked` mode, missing lock entries, changed digests, changed resolution rules, and unexpected followed dependencies MUST fail lock verification before cached results are trusted. The checker MUST NOT update the lock automatically. Unlocked operation is permitted, but the report MUST mark lock verification as absent. A lock command MUST write an explicitly named lock file and MUST preserve a previous file when inventory construction fails.

<a id="DDK-LOCK-003"></a>
### DDK-LOCK-003 — Runtime inputs

Execution evidence MUST additionally identify the executed implementation's bytes and format, any generated job or saved plan, effective bindings, source snapshot identifiers or file digests, parameter values or suitably redacted value fingerprints, semantic profile, and engine versions. Glob patterns MUST be expanded to an explicit file list before execution; the expanded list MUST enter the execution receipt. Native inputs MUST retain their reference scheme, namespace, exact version, and native digest algorithm rather than enter the file inventory as invented exports. Reuse of execution evidence MUST require matching inputs and check semantics. DDK MUST NOT store secrets in locks or reports.

<a id="DDK-LOCK-004"></a>
### DDK-LOCK-004 — Stable and volatile report data

Given the same locked inputs, requested checks, and tool versions, a checker MUST produce the same check identities, outcomes, reasons, and sorted diagnostics. Timestamps, run identifiers, elapsed times, and resource measurements MUST be segregated as volatile metadata. A cache MUST distinguish stable result content from those volatile observations.

<a id="DDK-LOCK-005"></a>
### DDK-LOCK-005 — Computation, qualification, and provenance

The runtime MUST own computation-reuse decisions. DDK MUST preserve runtime-issued computation and qualification identities separately from complete run provenance. Computation identity MUST account for exact consumed versions, schema interpretation and field identities, calculation semantics, and effective parameters. Qualification identity MUST additionally account for the exact candidate, complete required rules, evaluator identity, and evaluation/mapping semantics. A qualification-only change MUST NOT by itself invalidate reusable computed values. Endpoint changes MAY preserve computation identity only when input identity and semantic equivalence remain established. Unknown semantic equivalence MUST prevent reuse. Full tool versions, endpoints subject to redaction, limits, and observations MUST remain available as provenance; neither the whole project lock nor provenance alone is a computation key. DDK MAY cache its own check results under matching check prerequisites without duplicating native phase state.

<a id="results"></a>
## 13. Results and diagnostics

The report schema is [report.schema.json](../schemas/0.1/report.schema.json).

<a id="DDK-RESULT-001"></a>
### DDK-RESULT-001 — Four check outcomes

Every check instance MUST have exactly one status:

| Status | Meaning |
| --- | --- |
| `passed` | The named check established its stated relation within its declared scope. |
| `failed` | The named check established a contradiction or violated a required rule. |
| `unknown` | The check was attempted but available information or supported reasoning could not decide it. |
| `not_run` | The check did not run, for example because a prerequisite failed or a required adapter is absent. |

Each instance MUST identify its requirement, group, subject, required/applicable flags, and evidence level. `unknown` and `not_run` MUST include a reason. A result with `applicable: false` MUST use `not_run` and explain why. It does not block the overall decision.

<a id="DDK-RESULT-002"></a>
### DDK-RESULT-002 — Overall decision

The report MUST compute `decision` in this order:

1. `error` when an operational failure prevents a trustworthy run or required report completion.
2. Otherwise, `failed` when any applicable required check failed, or a declared warnings-as-errors gate failed.
3. Otherwise, `incomplete` when any applicable required check is `unknown` or `not_run`.
4. Otherwise, `passed`.

Optional failed checks MUST remain visible, even when they do not gate the decision. A passed decision MUST state the requested and completed profiles; it MUST NOT be summarized as proof that all implementations or datasets are correct.

<a id="DDK-RESULT-003"></a>
### DDK-RESULT-003 — Diagnostics

Every diagnostic MUST have a stable code, severity, message, and subject location. Related locations SHOULD identify the declaration responsible for a call failure. A checker MUST sort diagnostics by normalized source path, JSON Pointer, code, and check identity. Changing display verbosity or severity filters MUST NOT change the underlying results or exit code. Suggested fixes MUST be presented as suggestions, not applied automatically.

<a id="DDK-RESULT-004"></a>
### DDK-RESULT-004 — Evidence and coverage

A report MUST contain the loaded scope, requested check groups, available and missing adapter capabilities, mapping limits, dependency versions, and lock state. Evidence MUST distinguish authored claims, static inferences, and observed test results. Runtime evidence MUST identify its data snapshot. A report consumer MUST preserve unknown and not-run states rather than reducing every non-failure to success.

Executed passed or failed checks MUST attach at least one `evidenceRecords` entry. File evidence MUST identify kind, path, and SHA-256 digest of its actual bytes. Native dataset evidence for execution profiles MUST identify kind and an immutable `nativeVersion` using its reference scheme and native digest algorithm. Catalog observations can instead cite scheme-qualified exact references under DDK-CATALOG-003 and the underlying check records. Native reports, implementation artifacts, plans, fixtures, and dataset snapshots use separate entries as applicable. A native identity MUST NOT be relabeled as an artifact SHA-256 digest. Impact reports MUST populate the structured `impact` section with base/candidate projects, changed identities, and affected-consumer paths. Free-text summaries alone do not satisfy that structure.

<a id="DDK-RESULT-005"></a>
### DDK-RESULT-005 — Initial diagnostic families

A checker MUST classify initial diagnostic codes in these families: `DOC` for syntax and versions; `REF` for references and imports; `CALL` for interfaces and arguments; `DATA` for compatibility; `GRAPH` for step relationships; `POLICY` for project rules; `IMPACT` for changes; `LOCK` for inventory mismatches; `ADAPTER` for capabilities; `EXEC` for execution evidence; `CATALOG` for product, relationship, version, discovery, and lineage diagnostics; `CLI` for command usage and unexpected command failures; `QUALITY` for quality check runs; `DOCSPEC` for DocSpec input, schema, and job evidence; `ACTION` for actions offered on a row; `GAP` for source coverage gaps; `AVAILABILITY` for availability counts; `SQL` for query building inputs, and `TEST` for the conformance workflow. Codes MUST NOT be reused with a different meaning within specification version 0.1. The conformance suite records the precise codes required for its cases.

### 13.1 Illustrative diagnostics (informative)

```text
CALL-ARGUMENT-UNKNOWN: design revenue, step read-orders supplies region;
the selected reader declares country instead.

DATA-NULLABILITY: customers.customer_id permits null values;
the enrich input requires a non-null customer_id.

ADAPTER-CAPABILITY-UNKNOWN: plan output comparison was requested;
the tax component has no supported plan implementation.
```

<a id="DDK-RESULT-006"></a>
### DDK-RESULT-006 — Runtime outcomes and uncertain responses

Reports MUST keep check status separate from runtime execution and selection outcomes. Each submitted request MUST have an `operations` record identifying runtime, mode, request identity, known outputs, execution outcome, selection outcome, and reconciliation capability. Managed requests MUST record their original native operation ID before submission in a caller-owned request artifact or native protocol that remains recoverable after caller restart; a lost response MUST retain that ID for reconciliation. This does not require a DDK lifecycle database. A timeout or cancellation request MUST NOT establish that execution stopped, failed, or never began. Unknown execution or selection MUST include a reason. An empty observed-output list under uncertainty MUST NOT establish that no outputs exist. Resubmission under the same operation ID is permitted only under the runtime's idempotency guarantee; uncertainty MUST NOT automatically allocate a replacement operation. Bounded jobs MUST NOT claim durable reconciliation without an explicitly qualified tracking capability. A selected outcome MUST identify the exact candidate; quality-gated selection MUST also identify the runtime-accepted qualification. Caller-produced report validity alone MUST NOT establish runtime acceptance. Existing decision and exit-code precedence remains unchanged: an operational error can coexist with an unknown native outcome.

Execution `pending` means the native owner admitted the operation and confirms that computation has not started. It MUST remain distinct from `not_submitted`, `running`, and `unknown`. Recovery MUST compare the complete original prepare request when available, and preserve any supplied native request and candidate constraints without treating an intended candidate as observed. A later command timeout or refusal MUST NOT erase a confirmed historical selection or its accepted qualification. Historical selection does not establish that the candidate is still the current selection.

A native publication-intent action MUST use the `publicationIntent` report variant. It records a saved delivery decision, with computation and selection both `not_requested` and no data outputs or job-qualification claims. The command's request identity, native intent identity, and original producing-job identity MUST remain distinct. A verified native reference MUST preserve its table incarnation and record generation. `succeeded` requires a pinned native observation and explicit `retained` or `retired` payload state. An unbound inspect MAY report a pinned `not_found` observation; absence MUST NOT erase a previously verified saved decision. A later unconfirmed or refused refresh MAY preserve that historical identity, but its current payload state MUST be `unknown`. A lost initial freeze MUST be reconciled by replaying the exact original request unless an independently known native reference can constrain inspection. Saving the intent MUST NOT establish external authorization, dispatch, or publication.

<a id="cli"></a>
## 14. Command-line behavior

The executable name is `ddk`. The source implementation exposes these commands; the [implementation status](implementation-status.md) records their tested coverage.

<a id="DDK-CLI-001"></a>
### DDK-CLI-001 — Core commands

The greenfield CLI MUST expose `check`, `impact`, `catalog`, and `managed`. Retired framework verbs (`build`, `test`, `lock`, `files`, `stage`, `quality`) MUST NOT be exposed and MUST fail cleanly as invalid usage (`CLI-USAGE` / exit `64`). `catalog` resolves product definitions, recipes/jobs, and explicit native metadata inputs, then writes the requested catalog outputs, `catalog.lock.json`, and check report. `check` defaults to `core`. `impact` adds the impact profile and requires explicit base and candidate projects. Both `catalog` and `impact` accept repeatable `--peer-catalog <alias>=<dir>` bindings for imported peer catalogs ([DDK-CATALOG-015](#DDK-CATALOG-015)). `managed` exposes DocSpec-managed dataset operation inspection and reconciliation. The default command path MUST NOT run ingestion or production transformations; only `run` does ([DDK-CATALOG-016](#DDK-CATALOG-016)). Core invocation MUST accept a project path, optional lock path, `--locked`, output format, selection filter, and explicit additional permitted roots.

<a id="DDK-CLI-002"></a>
### DDK-CLI-002 — Exit codes

The CLI MUST return `0` for `passed`, `1` for `failed`, `2` for `incomplete`, and `3` for `error`. Invalid command usage MUST return `64`. Known malformed documents are check failures, not operational crashes. Unreadable required files, adapter process crashes, and resource exhaustion that prevent trustworthy completion are operational errors. The precedence in Section 13 determines the code when several conditions occur.

<a id="DDK-CLI-003"></a>
### DDK-CLI-003 — Machine output

`--format json` MUST write exactly one report object to standard output and send progress or logs to standard error. Human and JSON formats MUST express the same results and decision. When a command encounters an operational error after selecting JSON output, it SHOULD emit a valid error report where possible. Writing reports and generated bundles to files MUST be atomic; a failed command MUST preserve existing successful artifacts.

<a id="DDK-CLI-004"></a>
### DDK-CLI-004 — Explicit requested coverage

Commands MUST allow additional required check groups without editing project files. Command additions MUST NOT remove mandatory core groups. A missing requested adapter MUST yield required `not_run` results and exit `2`, not an implicit fallback. A build that supports only part of an explicitly requested export set MUST NOT claim a complete bundle or overwrite a previously complete one.

### 14.1 Illustrative commands (informative)

```sh
ddk check examples/commerce/project.ddk.json --format json
ddk impact --base base/project.ddk.json --candidate candidate/project.ddk.json
ddk compare released/turnout.parquet built/turnout.parquet --group state --group year
ddk catalog examples/commerce/project.ddk.json --metadata examples/commerce/catalog/metadata.example.json --metadata-adapter local --current-selection https://data.example.org/commerce public-revenue --export dcat --export openlineage --output build/catalog
ddk managed --help
```

<a id="integrations"></a>
## 15. Integration profiles

The detailed profile boundaries in [adapter-profiles.md](adapter-profiles.md) implement the requirements below. Their examples and version research are informative; explicitly numbered adapter requirements here are normative.

| Profile | Check groups | Principal evidence |
| --- | --- | --- |
| `core` | Six mandatory `core.*` groups | Declared |
| `impact` | `impact.consumers`, `impact.compatibility`, `impact.non-weakening` | Declared/inferred |
| `catalog` | `catalog.definitions`, `catalog.relationships`, `catalog.versions`, `catalog.evidence` | Declared definitions and cited native observations |
| `catalog.recipes` | `catalog.recipes` | Executed zero-row SQL preparation and job run through DocSpec over synthesized Arrow schemas |
| `catalog.jobs` | `catalog.jobs` | Declared DocSpec job productions, whole-job zero-row SQL gate, and zero-counter quality queries |
| `catalog.dcat` | `catalog.dcat` | Generated DCAT 3 discovery and checked access links |
| `lineage.openlineage` | `lineage.openlineage` | Declared job events and observed run events |
| `catalog.graph` | `catalog.graph` | DCAT 3 with PROV-O, DQV, VoID and SKOS statements, counted against the catalog |
| `catalog.rml` | `catalog.rml` | Generated YARRRML mappings; not executed by DDK |
| `odcs-cli` | `odcs.lint`, `odcs.versions`, `data.odcs` | Declared or executed, depending on command |
| `files.frictionless` (frozen) | `files.structure`, `files.constraints` | Executed |
| `ingest.dlt` (frozen) | `ingest.schema-policy`, `ingest.receipt` | Declared/executed |
| `plan.docspec-sql` | `plan.compile`, `plan.output` | Inferred from SQL through DocSpec |
| `execute.docspec-job` | `runtime.job` | Executed; bounded job, no implied durable recovery |
| `runtime.docspec-managed` | `runtime.managed`, `runtime.qualification` | Executed; qualified operation/backend pairs only |
| `plan.datafusion` (frozen) | `plan.compile`, `plan.consumer`, `plan.output` | Inferred from saved Substrait through DocSpec |
| `plan.substrait-validator` (frozen) | `plan.standard` | Inferred, bounded by validator coverage |
| `test.fixtures` (frozen) | `test.fixtures` | Executed |
| `test.portability` (frozen) | `test.portability` | Executed on identified engines |

<a id="DDK-ADAPTER-001"></a>
### DDK-ADAPTER-001 — Capability manifests

An adapter MUST publish a manifest conforming to [adapter.schema.json](../schemas/0.1/adapter.schema.json), naming its version, profiles, check groups, supported input standards and versions, mapping limitations, dependency versions, and evidence references. Execution capabilities MUST additionally name artifact formats, execution mode, backend, request kinds, and reconciliation support. Native-reference and quality-access support MUST be claimed separately. Installed executable code MUST NOT be imported merely to discover capabilities during a core check. A capability advertised as qualified MUST be backed by passing independent conformance cases for the claimed version tuple. An `experimental-unverified` manifest describes an experiment candidate and MUST NOT populate the report's qualified available capabilities.

<a id="DDK-ADAPTER-002"></a>
### DDK-ADAPTER-002 — Mapping coverage

For every requested dataset translation, an adapter MUST report each required facet as `exact`, `checked`, `unsupported`, or `unknown`. `exact` means the target declaration preserves the facet; `checked` means a separately identified executed test checks it rather than encoding it in the target schema. Uniqueness, nullability, missing-value handling, decimals, time zones, enums, and nested structures MUST be accounted for explicitly when present. A mapping entry or emitted configuration alone MUST NOT establish semantic support.

<a id="DDK-ADAPTER-003"></a>
### DDK-ADAPTER-003 — ODCS and shared definitions

The initial ODCS adapter MUST use the public ODCS 3.2.0 schema and preserve Data Contract CLI's documented local-definition semantics. Runtime quality and version checks MUST retain their engine, dialect, selected perspective, and underlying diagnostics. Network resolution MUST remain disabled for offline checking. A quality rule that the selected backend cannot execute MUST not be counted as a successful data test.

<a id="DDK-ADAPTER-004"></a>
### DDK-ADAPTER-004 — Files and ingestion

*Archived under [DDK-CONF-005](#DDK-CONF-005).* Standalone `files.frictionless` and `ingest.dlt` framework profiles (`files`, `stage`) are retired and preserved in `conformance/archive/`.

<a id="DDK-ADAPTER-005"></a>
### DDK-ADAPTER-005 — Substrait production and consumption

An adapter claiming Substrait support MUST identify its authoring input, producer version, encoded Substrait version, function-extension identifiers and algorithm-tagged digests, consumer version, and supported operations. DataFusion through DocSpec (`plan.docspec-sql` and `execute.docspec-job`) is the qualified producer and consumer. Tests and catalog job executions claiming Substrait execution MUST bind and consume the saved plan bytes via matching `stepPlans` receipts (`CATALOG-NATIVE-RECEIPT`) rather than silently rerunning original SQL. Ordinary SQL preparation and execution MUST NOT require a Substrait intermediate or imply Substrait support. Logical input bindings MUST resolve before consumer planning. Field order, names, nullability, and physical-type mappings MUST be explicit.

<a id="DDK-ADAPTER-006"></a>
### DDK-ADAPTER-006 — Independent plan checks

*Archived under [DDK-CONF-005](#DDK-CONF-005).* External `plan.substrait-validator` is archived in `conformance/archive/`.

<a id="DDK-ADAPTER-007"></a>
### DDK-ADAPTER-007 — Fixture and portability testing

*Archived under [DDK-CONF-005](#DDK-CONF-005).* Framework `test.fixtures` and `test.portability` profiles are archived in `conformance/archive/`. Project test suites own SQL fixtures beside project code and bind DocSpec job outputs against independent business expectations under [DDK-TEST-004](#DDK-TEST-004).

<a id="DDK-ADAPTER-008"></a>
### DDK-ADAPTER-008 — Execution boundary

Execution adapters MUST run only after explicit invocation of an execution profile with explicit bindings. Readers, SQL, custom functions, policy executables, and ingestion implementations are executable code, not ordinary document parsing. A custom function declaration MUST NOT be treated as an implementation. Execution runs MUST use local explicit scratch/output paths. Publication or changes to production destinations require a separate caller-controlled workflow; a passed DDK report MUST NOT publish automatically.

<a id="DDK-ADAPTER-009"></a>
### DDK-ADAPTER-009 — Generated bundles

*Archived under [DDK-CONF-005](#DDK-CONF-005).* Legacy `bundle.schema.json` and `ddk build` are archived; `catalog.ddk.json` and `catalog.lock.json` are the sole maintained release manifests.

<a id="DDK-ADAPTER-010"></a>
### DDK-ADAPTER-010 — Bindings and fixture values

*Archived under [DDK-CONF-005](#DDK-CONF-005).* Legacy `bindings.schema.json` and `fixture.schema.json` are archived; native execution inputs are declared on DocSpec `JobSpec` requests and catalog metadata records.

<a id="DDK-ADAPTER-011"></a>
### DDK-ADAPTER-011 — Execution responsibilities and modes

Execution integration MUST distinguish preparation, bounded execution, managed dataset operations, and quality evaluation. The initial application ports are `PlanService`, `JobExecutor`, and `QualityEvaluator`; `DatasetRuntime` MUST be introduced with the first managed workflow. A concrete adapter MAY implement several ports. Preparation MUST report inferred schemas and support without production-row scans. Bounded jobs MUST report known completed outputs on a returned partial failure without implying durable recovery. Managed capabilities MUST identify tested request kinds and backends, preserve stable native operation identity, and reconcile through the native runtime. DDK MUST NOT duplicate runtime phase state, retry decisions, retention authority, or selection authority. Ordinary SQL jobs MUST NOT silently become managed operations. These ports do not require separate servers or a universal calculation representation.

<a id="DDK-ADAPTER-012"></a>
### DDK-ADAPTER-012 — Exact native dataset access

A native binding MUST identify runtime, reference scheme and version, namespace, digest algorithm, and the unmodified native reference. The selected profile MUST validate the native reference shape and resolve an exact read view preserving consumed version, schema interpretation, native field IDs, and explicit name/order/type mappings. Its receipt MUST record those observations in `nativeReads`; declaration alone MUST NOT count as observed native access. Core MUST check only the wrapper and declared scheme support without contacting the runtime. A runtime MUST protect required inputs/candidates for the operation's lifetime and report unavailable protection or data explicitly; a captured identity alone does not establish availability. Missing data MUST NOT fall back to latest. An adapter MUST NOT export and reimport a native dataset merely to cross the DDK boundary. Explicit file exports remain separate artifacts with their own identities. A scheme using unsupported or mixed native digest algorithms MUST remain unsupported until its profile and representation are specified.

The explicitly selected `urn:ddk:docspec:source-arrow:2` read profile records the complete canonical **public source view**, including nested structs and list items, in the unchanged Arrow schema emitted by the native owner. Its separate field index MUST cover every observed node, preserve sibling position and the full field-ID path, and reject absent, duplicate or invalid native IDs, duplicate sibling names, incomplete children and unsupported types. Types, units, timezones, precision, scale, nullability and metadata belong to the captured schema; the index MUST NOT repeat or reinterpret those values. The profile supports the canonical source types stated by its maintained adapter, with explicit limits on schema depth and field count. It MUST NOT infer original integer widths, original timezones, UUID meaning from fixed-width binary, a physical table/snapshot identity, or a broader computed/group view. Its source-schema identity combines the exact VersionRef manifest digest with the observed schema ID and is not a full physical-view identity. Original declarations and native normalization provenance remain separate evidence. The unchanged v1 flat record remains interpretable as v1; v2 requires its explicit profile discriminator, so an older schema refuses it instead of interpreting a partial flat mapping as complete. Neither read profile establishes logical-option validation or candidate qualification by itself.

This v2 profile permits at most 16 field levels (roots count as level 1), 4,096 total nodes, 1,024 UTF-8 bytes per field name and 2 MiB for the complete field index encoded with the shared JSON serializer. These bounds apply before accepting the observation. The field-depth limit fits the existing receipt JSON nesting limit. Streaming completion additionally checks the exact recursive schema against the IPC schema with metadata, the complete row count, stream digest, EOF and successful child exit. Capacity, early close, malformed receipts and unsupported shapes do not establish a completed native read.

<a id="DDK-ADAPTER-013"></a>
### DDK-ADAPTER-013 — Qualification before managed selection

A quality evaluator MUST identify the exact candidate, complete resolved rule-set artifact and digest, evaluator version and development build identity, evaluation/mapping semantics, required check IDs, per-check outcomes, and native evidence. Rule-set artifacts MUST include followed definitions, effective rule parameters, and required coverage. Duplicate check IDs, missing required checks, failed, unknown, or not-run required results MUST prevent acceptance. Report consumers MUST NOT equate a well-formed `qualifications` record with runtime acceptance.

When quality gates selection, the native runtime MUST retain the candidate, accept evidence from the configured evaluator under a validated candidate/rule binding, and check accepted qualification with applicable authority conditions in the guarded selection decision. The admitted request MUST capture required rules and applicable policy preconditions; policy changes MUST NOT silently mutate it. A changed qualification request MAY reuse the same computed candidate under DDK-LOCK-005. Evidence for another candidate, rule set, or evaluator semantics MUST NOT qualify this selection. Checking a selected version afterwards is audit evidence, not a pre-selection gate. An unavailable exact-native quality bridge MUST leave that capability unqualified; file-backed success alone MUST NOT establish it. DDK MUST NOT add a generic validation framework or select the candidate itself.

<a id="DDK-ADAPTER-014"></a>
### DDK-ADAPTER-014 — Shared runtime guards for calculation formats

SQL and Substrait execution through DocSpec MUST use its admitted runtime context and applicable memory, spill, concurrency, function, and input-binding checks. Decoded Substrait MUST pass normalized-plan checks before execution; bypassing SQL parsing MUST NOT bypass equivalent execution restrictions. Unsupported functions, external reads, statement effects, or mappings MUST be refused or reported unsupported before effects. The adapter MUST identify the tested runtime/producer/consumer tuple and preserve unknown standard validity separately from consumer support. Memory claims MUST state whether limits cover engine-managed resources or the whole process. Updating DocSpec's unreleased API or dependency baseline is permitted, but a new tuple MUST be qualified before support is claimed.

<a id="security"></a>
## 16. Security, privacy, and resource limits

<a id="DDK-SAFE-001"></a>
### DDK-SAFE-001 — Offline and file boundaries

Core checking MUST disable network access by policy and MUST never dereference an identifier merely because it is a URL. Only explicitly registered artifacts, followed allowed references, and pinned schemas may be read. Permitted roots default to the real directory of the root project; additional roots MUST come from caller configuration, not an untrusted imported document. Escaping symlinks, disallowed file schemes, and unsupported remote references MUST produce explicit diagnostics.

<a id="DDK-SAFE-002"></a>
### DDK-SAFE-002 — Execution and secrets

A checker MUST NOT evaluate template expressions, Python object constructors, shell substitutions, or arbitrary import hooks while reading documents. Execution adapters MUST receive argument arrays or structured API values rather than concatenated shell commands. Credentials MUST be supplied through an explicit runtime mechanism and MUST be excluded from published reports, bundles, and locks. Source snippets containing designated secret arguments MUST be redacted.

<a id="DDK-SAFE-003"></a>
### DDK-SAFE-003 — Limits and cancellation

A checker MUST enforce configurable limits for document bytes, total project bytes, reference depth, parsed nesting, artifact count, graph edges, adapter runtime, and captured diagnostics. Initial defaults are 8 MiB per document, 64 MiB of authored project input, reference depth 32, nesting depth 64, 10,000 artifacts, and 100,000 step edges. Pinned upstream schemas are tracked separately from the authored-byte limit. Limits and overrides MUST appear in the report. Exhaustion MUST preserve partial diagnostics and produce an operational error, never a truncated success. Adapters MUST support cancellation requests and bounded log capture. They MUST distinguish stopping the caller's wait from confirmed native cancellation and preserve uncertain outcomes under DDK-RESULT-006.

<a id="DDK-SAFE-004"></a>
### DDK-SAFE-004 — Data lifetime

Fixture runners MUST clean up their own temporary successful-run data and MUST preserve failure evidence when configured, identifying its location and sensitivity. Runtime adapters SHOULD process the selected staged snapshot directly rather than make unnecessary full copies. Cached evidence MUST retain its input digests and MUST expire when its validity conditions change. Performance claims MUST identify measurements and the tested environment.

<a id="versioning"></a>
## 17. Versioning and extensibility

<a id="DDK-VERSION-001"></a>
### DDK-VERSION-001 — Version boundaries

`specVersion: 0.1` fixes document semantics within this draft series. Artifact `version` tracks the author's declaration independently. ODCS and ODPS versions, DCAT and OpenLineage specification versions, JSON Schema dialects, Substrait versions, adapter versions, and engine versions MUST remain separately represented. A tool MUST NOT infer one from another. Unsupported mandatory versions MUST be reported explicitly.

<a id="DDK-VERSION-002"></a>
### DDK-VERSION-002 — Extensions

DDK document extensions MUST live in the `extensions` object, keyed by an absolute URI. An extension that changes required validation behavior MUST be named in requested capabilities. Unknown optional extensions MUST be preserved without affecting core outcomes. New adapters MUST use explicit manifests; installation alone MUST NOT enable execution or change existing results.

<a id="DDK-VERSION-003"></a>
### DDK-VERSION-003 — Profiles and release claims

A release MUST publish its supported profile matrix, exact dependency tuples, conformance results, and unresolved limits. Reconciled with [DDK-CONF-005](#DDK-CONF-005), the first DDK product release MUST qualify `core`, `impact`, `catalog`, `catalog.dcat`, `catalog.graph`, `catalog.rml`, `lineage.openlineage`, `odcs-cli`, `plan.docspec-sql`, and `execute.docspec-job`. It MUST demonstrate ODPS resolution, DCAT discovery, OpenLineage design and run events, and execution of saved Substrait bytes via DocSpec job runs (`stepPlans` bound under [DDK-CATALOG-012](#DDK-CATALOG-012)). Users MAY install or invoke the offline checker independently (`core`, `catalog.definitions` / `catalog.definitions-only`). Managed dataset operations (`runtime.docspec-managed`) and recipe/job zero-row gates (`catalog.recipes`, `catalog.jobs`) qualify as declared optional profiles. An experimental capability MUST be reported with its actual coverage.

<a id="evidence"></a>
## 18. Conformance evidence

<a id="DDK-TEST-001"></a>
### DDK-TEST-001 — Independent expectations

A conformance claim MUST identify the requirement IDs and independently written cases it satisfies. Test expectations MUST come from this specification, public standards, or explicitly authored business examples. They MUST NOT be generated from the checker or transformation under test. Negative cases MUST verify both the diagnostic and the decision. Cases whose behavior is indeterminate MUST verify `unknown` and its effect on required coverage.

<a id="DDK-TEST-002"></a>
### DDK-TEST-002 — Required case families

A core checker MUST pass the active core families in [cases.json](../conformance/cases.json): syntax, namespace resolution, imports, parameter containment, policy references, lock verification, result aggregation, and execution isolation (retired framework cases remain archived in [conformance/archive/cases.json](../conformance/archive/cases.json)). An impact analyzer MUST additionally pass shared-definition change cases. Each claimed catalog or integration profile MUST pass its listed cases for the published tuple. Documentation-shape validation MUST NOT be reported as any of these runtime passes.

<a id="DDK-TEST-003"></a>
### DDK-TEST-003 — Release evidence

A release evidence bundle MUST include tool and dependency versions, test-case results, requested profiles, unknown/not-run inventory, expectation provenance, and measured resource results. Runtime claims MUST be reproducible from the released code and pinned public dependencies. A draft document or schema alone MUST NOT claim to be a conforming implementation.

<a id="DDK-TEST-004"></a>
### DDK-TEST-004 — Local stack demonstration

The first product release MUST demonstrate a connected local reference workflow using independently authored bounded inputs and expected rows. Resolve its ODPS product and ODCS datasets, check the job declaration and the impact of a definition change, and bind transformation inputs to exact staged snapshots. Execute SQL and replay the saved Substrait bytes through the qualified DocSpec path; compare each result with the independent expectations. Apply supported ODCS checks to the exact saved-plan output. Generate DCAT discovery and OpenLineage observations from actual retained execution (including `stepPlans`) and check records. A reader MUST use the generated DDK catalog to resolve that output before running a checked query. The evidence MUST form one connected path from input to reader.

Independent companion cases MUST cover nested/list paths, native binary values, composite keys, release-scoped identities, declared versus observed lineage, and version-bound checks. Wrong versions, incomplete keys, and missing required evidence MUST fail or remain incomplete as applicable. An unchanged metadata refresh MUST preserve reproducible outputs without reopening data payloads or rerunning their checks. A definition change MUST identify affected consumer outputs and check obligations.

When intake or ingestion is claimed, the workflow MUST pass the exact staged file inventory to execution. Managed qualification remains a separate typed operation/backend demonstration under DDK-ADAPTER-013, including exact protected candidate access, accepted evidence, guarded selection, reuse, and lost-response reconciliation. Project pilots, incumbent replacement, production publication, and maintenance removal are not prerequisites for this local demonstration.

### 18.1 Reference workflow scope (informative)

The [adopted build strategy](archive/early-build-plans.md#build-strategy-without-pilots) defines the local commerce workflow, a companion nested-data fixture, and the separate managed demonstration. [Deferred pilot notes](archive/early-build-plans.md#deferred-pilot-adoption-notes) retain future adoption work outside the current build.

<a id="catalog"></a>
## 19. Data product catalogs

Catalogs connect declared product meaning to exact data and evidence. The [catalog schema](../schemas/0.1/catalog.schema.json) defines the generated DDK catalog and the `project.catalog` configuration. Native manifests and receipts enter through explicit adapters. The generated catalog is a view of those inputs.

<a id="DDK-CATALOG-001"></a>
### DDK-CATALOG-001 — Fact ownership and scope

A catalog MUST identify the project revision, loaded definitions, exact source records, and adapter versions used to assemble it. References within the catalog MUST resolve to unique records within the declared scope or retain an explicit unresolved diagnostic. Maintained definitions own intended meaning and behavior. Acquisition records own capture and occurrence facts. Native execution and storage records own execution and retained-version facts. Publication records own release membership and selection. The catalog MUST cite the owner of each observed fact and preserve unresolved references and scope limits. Conflicting claims from the same authority for the same identity MUST produce a diagnostic. Claims from distinct scopes MUST remain distinguishable.

When retaining project extensions, keep each declaring project's identifier, exact version, import namespace, and namespaced values together. Assembly MUST NOT merge values from different declaring scopes or infer domain behavior from an unrecognized extension.

<a id="DDK-CATALOG-002"></a>
### DDK-CATALOG-002 — ODPS product and port resolution

The catalog profile MUST validate registered ODPS documents as `apiVersion: v1.1.0` against the [pinned ODPS schema](../vendor/odps/1.1.0/odps-json-schema-v1.1.0.json). It MUST use absolute product identifiers, an explicit product `version`, and exact `contractId` and `version` values for participating ports. At least one output port MUST participate. Resolve a port to a unique registered ODCS object with the matching contract ID and version. When a contract contains multiple registered objects, `project.catalog.ports` MUST select one by product alias, direction, port name, and port version. An explicit selection MUST match the port's contract ID and version. Ambiguous, duplicate, or mismatched bindings MUST fail. Product port versions identify definitions. Native data versions come from observations. Each product record MUST carry the ODPS `name`, `type`, `domain`, `status`, `description` (`purpose`, `usage`, `limitations`), and `context` its document declares, copied exactly; custom types keep their authored value.

<a id="DDK-CATALOG-003"></a>
### DDK-CATALOG-003 — Dataset, source, and exact version identity

Every dataset included in a catalog MUST have a `catalogId` that identifies its logical meaning across definition revisions. A generated definition MUST record the ODCS contract ID, version, selected object, and original document digest.

A dataset record MUST carry its registration's `role`, `layer` and `origin`, its contract's `status`, and its selected object's `description`, `tags`, and `context`. Its `contract` block MUST carry the contract-level `description` (`purpose`, `usage`, `limitations`), `context`, `tags`, `canonicalUrl` links, and the `slaProperties` entries that apply to the selected object, each copied exactly. A context string is ODCS shorthand for `{instructions}` and is recorded in that form. An SLA entry applies when it names no element, after the deprecated `slaDefaultElement`, or when one of its comma-separated elements names this object by shorthand `name` or `name.property`, or by a `schema/<id>` path. Entries that name only other objects are omitted. An element DDK cannot interpret attaches to no dataset and MUST produce an optional `unknown` result.

`origin` says whose assertion a dataset's content is:
- `publisher`: as the original publisher published it;
- `third_party`: another outside party's;
- `rule`: derived by deterministic code;
- `human`: authored or reviewed by a person;
- `model`: any value comes from a statistical, machine-learned or generative model.

A retained original MUST be `publisher` or `third_party`. Content of a `model` dataset MUST NOT be presented as a publisher's assertion.

- **Older projects.** The earlier value `derived` is still read. The catalog keeps it and reports a non-required `unknown` check, `CATALOG-ORIGIN-DETAIL`, because it does not say whether a rule or a person derived the content.
- **Model method record.** A `model` dataset carries a `model` record in its registration: the model `id`, its `version`, the `configurationSha256` of its prompt or configuration, and a `review` state, one of `unreviewed`, `spot_checked` or `reviewed`, with an optional `reviewer`. A record missing any of the four keeps the dataset in the catalog, but its origin evidence is `unknown` (`CATALOG-ORIGIN-METHOD`). The record is a declaration about the dataset, not about one version: DDK does not check the digest against any file, and a review state is the author's claim until run evidence binds it to a version. A public view withholds the record, and any method column, because neither has a disclosure grant; redacting a locally complete `model` record MUST NOT mark the public dataset's origin attribution `unknown`.
- **Method column.** An ODCS object MAY name its method column with the custom property `vendor: ddk`, `property: methodColumn`; the column attributes each row. The column MUST declare a non-empty closed set of allowed values (`enum` or `validValues`), and each declared value MUST be an origin value or a finer method that the column's own custom property `vendor: ddk`, `property: methodOrigins` maps to one, such as `{"exact_identifier": "rule"}`. DDK checks that the column is a top-level field with enumerated values and that every declared value is an origin or mapped to one without contradicting built-in origin names (`CATALOG-METHOD-COLUMN`). The SpicyRegs map's `entity-matches` is the worked example: its `method` column records how each match was made.

`layer` says how finished a dataset is: `original`, `source`, `extracted`, `linked` or `answers`. It is optional, and it is a different fact from `role`.

- **One layer.** Older catalogs state the layer as the first folder of the dataset's alias (`source/bills`) or as a `layer:` tag on its object or contract. Readers MUST still accept those, in the order field, folder, tag. When the places that state a layer disagree, the check MUST fail (`CATALOG-LAYER-CONFLICT`) and name each place.
- **Never inferred.** A reader MUST NOT derive a layer from a role, an origin, a recipe or a word in a name. Without a stated layer, it is not stated.
- **Missing role.** A dataset without a `role` MUST produce a non-required `unknown` check, `CATALOG-ROLE-MISSING`. Exports MUST carry on and say the role is not stated.
- **Assistants.** A catalog tool for AI assistants MUST return each dataset's `role`, `layer` and `origin`, with `not stated` for a missing one, and the sentence people see about who made the values.

A version MUST identify the applicable definition and an exact native reference with its scheme, authority, and opaque native value. The scheme owns value interpretation and any digest or field identity it supplies. Opaque identifiers MUST retain their native meaning. A representation MUST identify the exact version to which it applies. Source occurrences MUST be distinguishable from content objects and from interpretations or corrections. A dataset version MUST link known source occurrences where the native records establish the association. An original MAY be represented by an occurrence and retained-content reference when a tabular definition does not apply.

A DocSpec Parquet-directory observation MUST retain the native sorted member inventory, each member's exact path, SHA-256 and byte count, and the aggregate inventory identity. `urn:ddk:version:docspec-parquet-directory-sha256` identifies the native SHA-256 of compact UTF-8 JSON `[relative_path, sha256, bytes]` tuples in native sorted order; it MUST NOT be represented as the byte hash of one file. Catalog mapping MUST validate the aggregate digest, complete unique member inventory and total byte count without opening payloads. The bounded local reader profile currently admits flat directories only and MUST refuse nested directories before submission; missing, changed or unverified members cannot support complete-success claims.

A catalog-only mapping of a native table MUST preserve the original table identity, metadata location and byte identity, selected snapshot including an explicit empty selection, and schema identity. Its source-version identity MUST exclude local aliases, operation IDs and retained-copy locations. Native schema observations and custody evidence MUST remain attributable to each original run. A catalog reference alone MUST NOT imply runtime resolution, current retention, producer qualification or an available representation. The [local native-table mapping](catalog-api.md#native-table-catalog-observations) defines the existing adapter's scheme interpretation.

<a id="DDK-CATALOG-004"></a>
### DDK-CATALOG-004 — Faithful descriptions and scoped relationships

Catalog descriptions MUST preserve nested paths, list element traversal, meaningful ordering, native binary types, composite keys, and virtual identities with their scope. They MUST distinguish source literals from documented conversions and corrections. Use supported ODCS references where they carry the required meaning. A project MAY add a typed relationship for missing semantics. Path segments MUST distinguish a literal field name from list element traversal. Relationships MUST identify endpoints, ordered key components, matching rules, cardinality, null handling, scope, resolution expectation, and meaning. A declared link and its measured resolution are separate records. Relationship self-links and cycles are valid. Release-local references MUST bind to the same exact release when resolved for use.

The initial shared match rule is `equal`. Pair components in declared order and require every component to match. Supported comparisons use exact integer values, identical Unicode code-point sequences for strings, identical bytes for binary values, and the same calendar day for date values in the same declared calendar. Preserve declared type and scope and require compatible types. When `equal` pairs two `string` leaf fields whose `logicalTypeOptions` both declare `pattern` and the patterns differ, or both declare `format` and the formats differ, the offline checker MUST fail with `CATALOG-KEY-FORMAT-CONFLICT` without opening data payloads. Apply the declared null policy before comparison. `skip` yields no match for a pair with a null key component, `reject` treats that key as invalid, and `match` matches null only to null at the same component. Treat a missing path as unresolved unless the owning definition supplies its interpretation. Report unresolved null handling or unsupported types as `unknown`. A list traversal selects elements for comparison and retains occurrence context. Project-specific conversions, list overlap rules, and other comparison semantics use `project_rule` with an exact versioned rule reference. One rule is shared, so that catalogs need not restate a common conversion as an `equal` match that finds nothing: `urn:ddk:rule:zip-first-five` version `1.0.0` matches two text values when both are ZIP Codes that start with the same five digits. A ZIP Code here is five ASCII digits, or nine with or without a hyphen after the fifth. The rule takes one top-level column at each end and applies in both directions. A value of any other form, such as a six-digit postcode of another country, has no key and matches nothing. The offline checker MUST validate supported endpoints and key rules and report unsupported reasoning as `unknown`. A supported comparison describes expected behavior. It takes executed evidence to establish actual matches or cardinality.

An external endpoint MUST retain its external identifier (`external`), optional `externalDataset`, `externalKeyFields`, and `limitations`, and its declared resolution meaning. It does not become a local dataset alias or authorize fetching the target. The shared checker MUST retain an unsupported external comparison as `unknown`. A relationship MAY record an `unresolvedReason` (`scope_boundary`, `design_optional`, `polymorphic_key`, `publisher_defect`, or `unmeasured`) and evidence-backed `joinMetrics` (`matchedRows`, `totalSourceRows`, `floorPct`, `basis`, `record`); when both `matchedRows` and `totalSourceRows` are present, `matchedRows > totalSourceRows` MUST fail with `CATALOG-JOIN-METRICS-RANGE`. Several identities MAY use the same virtual field when its path, type, and scope agree; conflicting meanings MUST fail resolution.

**Concepts.** A field that references a registered shared definition, through `authoritativeDefinitions` of type `definition`, carries that definition's concept. The concept is named by the definition's `vendor: ddk` custom property `concept`, or else by an IRI under the catalog identifier; two definitions MUST NOT claim the same concept IRI (`CATALOG-AUTHORITY-CONFLICT`). A definition MAY classify its concept with `vendor: ddk`, `property: conceptKind` as `identifier` or `attribute`; an invalid value fails with `CATALOG-CONCEPT-KIND`, while a concept-bearing definition (`concept`, `exactMatch`, or `closeMatch`) that omits `conceptKind` records a non-required warning (`CATALOG-CONCEPT-KIND-MISSING`) and defaults to `attribute` (ordinary shared property definitions default to `attribute` without warning). An `identifier` concept MAY declare `vendor: ddk`, `property: iriTemplate` containing `{value}` to link values to canonical external resources; declaring `iriTemplate` on a non-`identifier` concept or omitting `{value}` MUST fail with `CATALOG-CONCEPT-IRI-TEMPLATE`. The catalog's `concepts` list each concept with its definition, `conceptKind`, optional `iriTemplate`, and the local or imported peer (`catalog` alias) dataset fields that carry it, so a consumer can ask which datasets carry concept X across federated catalogs. It also lists the definition's `exactMatch` and `closeMatch` custom properties and its `canonicalUrl` links. A public view keeps `conceptKind` and only fields whose path is granted, while every other value (`iriTemplate` in `identifiers` or `locations`, matches in `identifiers`, canonical URLs in `locations`) needs its own grant. A concept IRI or match the policy does not list among its identifiers is omitted, or, for the concept itself, minted again from the public definition alias. Catalog change-impact comparison (DDK-CATALOG-010) and paired public/private catalog verification (DDK-CATALOG-007) include `concepts`.

An inline `vendor: ddk`, `property: concept` tag alone creates no catalog entry. For each such tag on a selected property, nested field or array item, `check` and catalog assembly MUST warn (`CATALOG-CONCEPT-UNLINKED`) if that field lacks an `authoritativeDefinitions` link of type `definition` to a registered, resolved local definition. A documentation URL, an unregistered file or a fragment pointing to another dataset field cannot supply that link. The warning is non-required and leaves any reference failure or unknown result in force.

**Other names and use of columns.** ODCS `synonyms` give the other names of a table or column, and ODCS `context` gives guidance for assistants. A column MAY also say how it is used in one custom property, `vendor: ddk`, `property: semantics`. Its fields have the names and values of the Apache Ossie draft, and all are optional:

- `is_time`: `true` when the column places a row in time, whatever its type. `false` takes a date, such as the day a file was loaded, out of that role.
- `default_aggregation`: `sum`, `avg`, `min`, `max`, `count`, `count_distinct`, `median`, `stddev`, `variance` or `none`. `none` says that a number is not to be added up or drawn as an amount.
- `default_time_granularity`: `day`, `week`, `month`, `quarter`, `year` or `auto`.

These are suggestions. They MUST NOT change the result of a query, and a consumer MUST NOT report a guess as a declaration. `ddk check` MUST fail (`CATALOG-COLUMN-SEMANTICS`) for a name or value outside this list, an aggregation of numbers on a column that is not a number, and a time bucket on a column with `is_time: false`. A public view that shows a field's description also shows its synonyms, as plain names, and these fields.

`ddk ossie` writes a compiled catalog as one Ossie document. It MUST leave out what that format can't state truthfully, such as links that hold only under a condition or join many rows to many, and MUST list each omission. Ossie is an unreleased draft, so this output is not part of a catalog, its lock or a release claim.

**Concept joins.** When both endpoints of an equal-value relationship path reference shared definitions (or imported peer concepts under [DDK-CATALOG-015](#DDK-CATALOG-015)), they MUST reference the same definition, or two whose concepts are the same or directly linked (one hop) by `exactMatch`, or two `identifier` concepts that share at least one `exactMatch` URI, or a pair a `concept-joins` policy rule declares compatible (DDK-POLICY-005). Otherwise the relationship's `/concepts` check fails with `CATALOG-RELATIONSHIP-CONCEPT`. By default that failure is not required and carries a warning; when a `concept-joins` rule of the project that declares the relationship sets severity `error`, it is a required failure. A project's rule never governs another project's relationships. Endpoints without a definition are not checked.

A declared `row_position` identity MUST participate in complete-key reasoning within its same-release scope, including when other physical keys exist. It MUST NOT require a duplicate `key` declaration on the same virtual field. This reasoning MUST NOT establish actual row positions, uniqueness, or relationship matches.

A programmatic catalog assembler MAY receive an explicitly supplied relationship profile for declaration reasoning beyond the shared rules. DDK MUST retain its own path, key completeness, key order, scope, supported-type, and null-policy checks before invoking that profile. Equal endpoint arity and pairwise shared comparison types apply to `equal`; a `project_rule` profile MUST assess its declared matching shape, including different source and target component counts. The profile MUST receive isolated immutable declarations and resolved key definitions, and return supported, failed, or unknown reasoning with a reason. Missing support, unsupported exact rule versions, malformed results, and profile errors MUST preserve uncertainty. The profile MUST NOT establish observed matches, cardinality, external target existence, or qualification from declarations alone.

The selected profile MUST identify its exact tool revision and either captured local source bytes or an exact source/distribution pin. Catalog and lock provenance MUST retain that identity and any captured source digest. A supplied source file identifies those bytes; it does not prove the callable's correspondence to them or its dependency closure. Core checks MUST NOT discover, import, or invoke such implementations. Public output MUST require explicit disclosure of the selected profile identity and apply the ordinary source/evidence disclosure rules.

<a id="DDK-CATALOG-005"></a>
### DDK-CATALOG-005 — Observed runs and version-bound evidence

The catalog MUST identify each included production definition and its declared input and output dataset definitions. The production reference MUST resolve to the selected component or design, or to a DocSpec job under [DDK-CATALOG-012](#DDK-CATALOG-012). The catalog MUST distinguish those declarations from the exact sources and versions observed in a run. An observed run MUST preserve its native operation reference, outcome, source record, and observed inputs and outputs. Record `inputCoverage` separately from execution outcome. `complete` requires native evidence that the recorded inputs exhaust the stated run scope. `partial` identifies a known incomplete set, and `unknown` records an unresolved claim of coverage. An empty input list with unknown coverage leaves consumption unresolved. Capture, retention, and availability observations establish only their own facts.

A check summary MUST identify the exact version, versioned rule, evaluator, checked scope, status, and underlying evidence or reason for its absence. Qualification MUST use the check reducer and requested coverage of Section 13. Required missing evidence MUST remain `unknown` or `not_run`. Catalog assembly MUST distinguish success at describing the supplied observations from qualification of the data for a requested purpose. A queryable dataset MAY remain visible with unresolved qualification. Reuse evidence only when target, rule, evaluator, scope, and original custody assumptions still apply. Preserve the assurance level of a presence check. Version records MAY carry observed `dates` (`publishedAt`, `retrievedAt`, `sourceUpdatedAt`). Coverage observations MUST retain their units, scope, and optional `kind`, `stage`, and `bounds` (`{field, min, max}`). A `complete` or `partial` coverage claim MUST identify either its comparable `[observed, expected]` population counts or explicit `bounds`; `bounds.min > bounds.max` on comparable values fails with `CATALOG-COVERAGE-CONFLICT`. Unknown coverage MAY report a known observed count. Representations MAY record `byteSize`, `rowCount`, and shard `members` (`path`, `sha256`, optional `byteSize`, `rowCount`, `rowRange`); when `members` are present, assembly MUST verify unique member paths, `sum(member.byteSize) == byteSize` when member and total byte sizes are given, and contiguous half-open `[0..rowCount)` `rowRange`s matching each member's `rowCount` (`CATALOG-REPRESENTATION-SHARDS`).

A managed-job mapper MUST bind the exact captured production and dataset definitions to the original native request and account for every input and output within its stated scope. Native policy acceptance MUST NOT imply coverage of unrelated authored field rules. An explicitly supplied application generator MAY bind authored facets to exact original native reports. The mapper MUST reproduce those bindings from immutable captured definitions and original JobSpec bytes, verify exact accepted report membership and outcomes, and retain generator identity separately from evaluator identity. Missing support and changed or incomplete bindings MUST remain unknown. Metadata MUST NOT load generator code.

A nondefault managed output-schema interpretation MUST be selected explicitly
for each dataset it affects and included in the original captured definition
identity. The mapper MUST preserve the default interpretation for unselected
outputs and MUST NOT fall back when a selected interpretation is unsupported.
Type-representation options and row-value constraints MUST retain their distinct
evidence requirements. The explicit
[Arrow declaration observation profile](arrow-declaration-profile.md#observing-managed-output-schemas)
reuses the maintained declaration mapping; it does not execute value checks.

When the accepted policy ID is the original admitted policy ID, its policy bytes and authority conditions MUST agree with that original request. A distinct native requalification policy MAY change those conditions while retaining the original request unchanged. An incomplete native observation MUST NOT invent a binding to the current production definition.

Native output-schema facts, accepted row counters and supported export invariants MUST retain their distinct scope. Nonnull evidence MUST NOT imply uniqueness. Ordered-export uniqueness MUST cover the entire authored key under the exact supported native interpretation; a unique larger tuple MUST NOT qualify a subset. A composite nonnull claim MUST account for every key field in the same exact output. These facts MUST NOT replace required native policy acceptance or execution qualification.

<a id="DDK-CATALOG-006"></a>
### DDK-CATALOG-006 — Release composition, selection, and access

A release MUST name its native identity and exact version membership within the catalog's explicit scope. A selection MUST name its authority, purpose, observed time, and release. The catalog records publisher selections observed for the build. Retain historical membership as release records and keep previously resolved bindings with their original selection evidence. When a consumer uses a query or navigates a version-scoped relationship, its binding MUST identify the applicable selection record or explicit release and the exact dataset versions used. If the operation allows an explicit version pair, bind both exact versions and their applicable scope. Resolve the binding before use and report missing or ambiguous required inputs. A checked query MUST record the resolved binding with its result. A newer selection MUST leave previously observed run bindings and historical release membership intact.

Local release observations MUST contain their exact native reference. A public
view MAY withhold that reference while preserving an explicitly disclosed
release identifier and its disclosed version membership. Such a record MUST
contain `referenceDisclosure: "withheld"` and MUST NOT contain `reference`.
Only an explicit `nativeReferences` grant permits the reference. Removing any
member from a complete release MUST change its public membership to `partial`;
existing partial or unknown membership MUST NOT be upgraded. A public selection
still requires its disclosed authority and release. These disclosures MUST NOT
imply data access, native selection or publication authority.

Retention, successful parsing, qualification, representation availability, and selection MUST be reported from their respective evidence. A valid empty output, known absence, unresolved coverage, and acquisition failure MUST remain distinguishable. Supported query examples MUST identify their dialect, input datasets, parameter schema, and result grain or the dataset definition that owns that grain. Discovery MUST treat examples as documentation.

Recipes MAY carry a title, ordered notes, and `contextualRelationships` for explanatory links. Each contextual link MUST resolve to a declared relationship. It MUST NOT add an unread endpoint to the recipe's inputs or execution binding. When positional parameters are used, `parameterOrder` MUST name every parameter property exactly once in the intended order. Consumers MUST preserve that order and MUST NOT infer it from object keys or the schema's `required` array.

**Key indexes.** An external catalog release MAY list sorted key files in the top-level extension `urn:ddk:catalog:key-indexes`, as `{"schemaVersion": 1, "indexes": [...]}`. Each entry MUST hold `dataset` (an alias in this catalog), `columns` (1 to 8 top-level scalar columns in index order), an `https` `url`, the file's lowercase hex `sha256` and positive `byteSize`, its `rows`, and `unique`, and MAY also include `footerSha256` (64-character lowercase hex digest of the Parquet footer metadata bytes) and `etag` (a non-empty strong HTTP entity tag string without surrounding whitespace or weak `W/` prefix). No other entry fields are allowed. Rows identify positions across the dataset's pinned files in member order, so `rows` MUST equal the rows this release pins, and a mutable dataset MUST NOT have an index. A dataset and column order MUST have at most one entry, and an empty list omits the extension. Each key-index file MUST be a Parquet file whose top-level columns are the indexed `columns` followed by an int64 `__row_pos` column sorted in ascending key column order and then ascending `__row_pos` order, and whose Parquet footer `key_value_metadata` includes a single `ddk.key_index.v1` entry holding JSON `{"version": 1, "columns": string[], "rows": int, "members": [{"sha256": "<64-hex>", "rows": int, "byteSize": int}]}` matching the declared columns, total row count, and pinned members in order (with bare 64-character lowercase hex `sha256`). Legacy `spicy_regs.key_index.v1` metadata is retired and MUST NOT be emitted or accepted; consumers MUST require `ddk.key_index.v1` and MUST NOT fall back to `spicy_regs.key_index.v1`. An index file contains every value of its columns. Every column MUST therefore be disclosed, and a public view MUST drop an entry when it withholds any of those columns, the dataset's native reference or its file locations, or when the entry belongs to an imported project. `unique` is informational. Every refusal caused by this extension alone MUST use the code `CATALOG-KEY-INDEX`, whether its shape, URL, dataset, columns, rows or disclosure is at fault, so that a publisher can publish the same release without it. Other refusals MUST NOT use that code. Consumers MUST verify declared `etag`, whole-file `sha256` when read in full (`byteSize <= 65536`), and `footerSha256`, alongside footer member coverage against the pinned members before use; key-index files larger than 64 KiB (`byteSize > 65536`) MUST be cryptographically sealed with `footerSha256` and consumers MUST reject unsealed indexes above 64 KiB and fall back cleanly to scanning without using an unverified or mismatched index. See [offline conformance tests](../tests/test_key_indexes.py).

<a id="DDK-CATALOG-007"></a>
### DDK-CATALOG-007 — Local assembly and output integrity

The catalog command MUST take an explicit project and output set. It MUST support a definition-only build with no metadata adapter and no inferred availability. When supplied, `--metadata` names a local input and `--metadata-adapter` selects its reader. Each `--export` names a generated companion format. Adapters MUST read existing owner records where available and preserve their assurance and scope. Ordinary assembly MUST reuse admitted metadata without opening, rehashing, or copying data payloads or rerunning their checks.

Resolve authored recipe SQL against its declaring document. Publish each included recipe as a companion file with the original SQL bytes and a digest under `files`. The generated recipe's `sql` path MUST resolve relative to the catalog to that file. Its original source and digest MUST appear in the input inventory. Any other retained relative path MUST carry its resolution origin. Companion paths MUST resolve uniquely inside the output set. The public view MUST apply an explicit disclosure policy to SQL, locations, identifiers, and evidence links before writing them. A recipe whose SQL cannot be disclosed MUST be omitted from the public view with a diagnostic.

The disclosure policy shape is defined by `catalog.schema.json#/$defs/disclosurePolicy`. Public definition disclosure MUST name allowed field paths for each disclosed dataset. Retain only those fields, necessary structural ancestors, supported types and nullability, and explicitly allowed descriptions. A disclosure-only empty path MAY grant root metadata, including its description when descriptions are enabled; it MUST NOT grant child fields or native/custom properties, except the synonyms and `semantics` of the root and of each granted field ([DDK-CATALOG-004](#DDK-CATALOG-004)), which follow `descriptions`. Identity and relationship paths MUST remain nonempty; when `definitionFields` restricts a dataset's fields, public `identities` and `relationships` MUST retain only entries whose field paths are completely granted, and non-virtual `key` identities whose field paths are completely granted are retained even when `descriptions` is false. Mark the disclosed paths so consumers can identify a partial definition. The root object name MUST follow the disclosed object identity. Unlisted siblings, private native references, and all other custom properties remain withheld. Public product and dataset records keep `type`, `status`, `role`, and `origin`; their names, domains, descriptions, contexts, tags, and SLA entries require `descriptions: true`, and each canonical URL also requires its exact value in `locations`. Public SLA and context entries keep plain values only: an SLA entry whose element names a field or another object is withheld, and entry identifiers, links, and custom properties are dropped. Project extensions require an explicit grant for the source project's exact identifier and version and the selected extension namespaces; granting one scope MUST NOT merge it with another. An extension value is opaque: when a granted value, or a `/`, `:`, `#`, or space-separated part of it that is not itself a granted alias or identifier, names a withheld alias, namespace segment, object or port name, or record identifier, assembly MUST refuse the public view rather than edit the value.

An opaque composite `physicalType` MUST remain withheld unless `definitionPhysicalTypes` explicitly grants its nonempty field path. Each grant MUST identify a disclosed dataset, resolve to an existing nonblank native type, and require disclosure of the complete modeled subtree at that path. A parent grant alone MUST NOT grant descendants. Copy the original type string exactly; do not parse, normalize, or reverse-compile it. Explicit permission covers the entire opaque string, including native-only names that the logical definition does not model. Modeled coverage alone MUST NOT imply that permission or logical/native completeness. Declared objects and arrays remain composite even when their modeled children are absent. Root disclosure MUST NOT grant native type text. An incoherent type grant MUST fail disclosure and preserve the prior complete output set. Existing scalar type disclosure remains unchanged.

`logicalTypeOptions` MUST remain withheld unless `definitionLogicalTypeOptions` explicitly grants its nonempty field path. Options may contain patterns, bounds, time-zone details or required property names, including names absent from the modeled children. Each grant MUST identify a disclosed dataset, resolve to an existing options object, and require disclosure of the complete modeled subtree at that path. The grant permits the entire original options object; copy it exactly without defaults, filtering or coercion. An empty object remains an empty object. A root, structural-ancestor, description or physical-type grant MUST NOT grant these options, and a parent options grant MUST NOT grant its descendants. An incoherent grant MUST fail disclosure and preserve the prior complete output set. Disclosing options establishes their authored meaning, not native execution or quality-check support for them.

Public version records retain `dates` and `coverage` (with redacted evidence records) only when `descriptions` is true. Public relationships retain `unresolvedReason`, external target descriptions, and `joinMetrics`, redacting `joinMetrics.record` unless its URI is granted in `evidence`. Public representations retain `byteSize` and `rowCount`, keep relative `members` paths when `location` is granted in `locations`, and strip `members` whenever `location` is absent. After redaction and companion generation, every `public` catalog assembly MUST scan `catalog.ddk.json` and all generated companion files for local filesystem path prefixes (`/Users/`, `/home/`, `/private/tmp/`, `/private/var/`, `/var/folders/`, `C:\Users\`), private storage schemes (`file://` unless explicitly granted in `identifiers`, `evidence`, or `nativeReferences`, plus `s3://`, `r2://`, and `gs://`), and URL userinfo credentials (`https?://user:password@...`), failing with `CATALOG-PUBLIC-NO-LOCAL-LEAK` before any artifact can be published.

A programmatic assembler MAY return an admitted catalog and its exact companion bytes while required checks remain incomplete or failed. Their presence MUST NOT establish qualification or authorize publication. Preserve the report and every required outcome. Public results MUST filter both content and diagnostics for the requested audience, including failures before assembly. Complete publishable output sets MUST be available only for passing results. An optional filesystem writer MUST use the same admitted bytes and preserve the previous complete output set on failure.

An assembler MAY expose its full admitted metadata as explicitly private `local_catalog`, alongside the requested-audience catalog. Both MUST use the same captured source snapshot without another load or schema owner. Structural admission failure MUST leave the private catalog absent; unresolved qualification or a later disclosure failure MUST NOT turn that metadata into a passing result. Private metadata MUST NOT enter public companions or artifacts through this API.

An explicitly requested paired private output MUST reuse that same admitted snapshot and original companion bytes. It MUST remain absent unless all required checks and both standard output preparations pass. Its private lock extension `urn:ddk:catalog:paired-public-view:1` MUST contain exactly `catalog` (the unchanged catalog identifier), `publicLockSha256` (the exact public lock digest), and `datasets` (one `{id, publicAlias, localAlias}` entry per disclosed dataset, in public dataset order). This association MUST NOT enter public artifacts or imply data qualification. A paired reader MUST require external pins for both complete artifact sets and MUST verify the exact association and preserved version, representation, release membership/completeness, selection, named recipe-input and SQL identities. Private metadata MUST NOT authorize private fields through a public request. A data provider MUST enforce the public field scope independently of the paired catalog association.

Every build MUST write the catalog lock, `catalog.lock.json`, as its inventory.
- **Hashes.** It records SHA-256 hashes of the original bytes for the project closure, followed shared definitions, parameter schemas, followed recipes, the metadata input, the disclosure policy and adapter capability manifests.
- **Versions and identities.** It records schema versions and revisions, resolver identity and version, selected ODCS objects and tool versions. Development builds also record their source commit and built-distribution digest, even when their version string matches a release.
- **The request.** It records the requested outputs and audience, the current selection selector when supplied, and the selected metadata adapter when used.

Hashing MUST NOT depend on a reserialized YAML or JSON representation. Different objects selected from the same file MUST retain their individual selections and share the byte digest. A catalog reader MUST verify each output against this lock. The `catalog` command verifies no earlier lock and MUST refuse `--lock` and `--locked` as invalid usage. Identical inputs and mappings MUST produce reproducible catalog content and artifact digests. A successful build MUST inventory generated files and their digests and atomically replace the complete output set. Missing required formats MUST preserve the prior complete output set and follow DDK-CLI-004.

<a id="DDK-CATALOG-008"></a>
### DDK-CATALOG-008 — DCAT 3 discovery

A `catalog.dcat` producer MUST generate a DCAT 3 JSON-LD document with stable resource identifiers, datasets and their available versions, and supported distributions or data services. Version relationships MUST preserve the original identity and revision semantics. Access descriptions MUST reflect the exact representation and audience. When a distribution's representation records `byteSize`, the export MUST emit `dcat:byteSize` typed as `xsd:decimal`. When a version records `dates.publishedAt` or `dates.sourceUpdatedAt`, the export MUST emit `dcterms:issued` and `dcterms:modified` (`xsd:dateTime`), and when `coverage[].bounds` supplies ISO `date` or `date-time` `min` and `max` values, it MUST emit a `dcterms:temporal` `dcterms:PeriodOfTime` carrying `dcat:startDate` and `dcat:endDate`.

For a DCAT, graph or RML export, the caller MAY request `--current-selection <authority> <purpose>`; the graph carries the DCAT statements, and the RML export binds the same versions (DDK-CATALOG-014). Record that choice as `currentSelection` in the generated catalog and catalog lock. For each dataset, use the publisher's supplied current selection records with that exact authority and purpose whose releases contain a version of that dataset. The adapter MUST distinguish those selections from historical release membership. A single matching selection with a single version permits `dcat:hasCurrentVersion` and MUST be cited. Omit the assertion when the caller supplies no selector or the dataset has no match. Multiple distinct matches or multiple versions in the matched release for that dataset MUST fail the requested export. Disjoint publisher selections can serve different datasets in one export. File order, observation time, and catalog generation MUST NOT break ties. Quality and provenance details MAY link to the DDK records that carry their full scope. Validation MUST use an independent JSON-LD reader and the DDK DCAT mapping cases.

When logical datasets represent periodic editions of one logical series (such as annual releases, biennial legislative cycles, or numbered editions), the catalog and its discovery graph MUST represent them as DCAT 3 `dcat:DatasetSeries`. Series membership and edition ordering MUST derive strictly from declared definition sources: artifact `series` configuration in `project.ddk.json`, catalog `series` configuration, or ODCS dataset contract custom properties (`vendor: ddk`, `property: series`). The graph MUST emit a `dcat:DatasetSeries` resource typed with `@type: "dcat:DatasetSeries"`, each member dataset MUST link to the series via `dcat:inSeries`, the series node MUST assert `dcat:first` pointing to the earliest admitted edition and `dcat:last` pointing to the latest admitted edition, and successive editions MUST assert predecessor links `dcat:prev` and `dcat:previousVersion`. Edition ordering MUST be determined solely by maintained edition identifiers (numeric, year/cycle interval, ISO date, or ordinal sequence); observation timestamps, file modification times, and array declaration order MUST NEVER confer edition ordering or latest-edition authority. Missing, tied, or contradictory edition metadata MUST fail catalog assembly (`CATALOG-SERIES-ORDER-AMBIGUOUS` or `CATALOG-SERIES-CONFLICT`) rather than inferring an ordering or publisher selection. In public disclosed views, series nodes are disclosed only when permitted by disclosure policy and containing disclosed members; withheld predecessor editions advance `dcat:first` to the earliest disclosed edition and omit predecessor links to undisclosed datasets.

<a id="DDK-CATALOG-009"></a>
### DDK-CATALOG-009 — OpenLineage design and run records

A `lineage.openlineage` producer MUST generate `JobEvent` records for declared production definitions and `RunEvent` records for supported, observed lifecycle events. Validate each against the [pinned event schema](../vendor/openlineage/1.55.0/OpenLineage.json). Preserve existing OpenLineage namespace and name pairs, run IDs, and native version facet values when the source identifies the same entity. For identities without existing OpenLineage records, use a deterministic adapter mapping following the supported data source's naming convention. Give distinct physical datasets distinct OpenLineage identities even when they share a logical catalog ID. Resolve or report conflicting mappings before emitting them. Repeated import of the same source event MUST preserve its identity.

Record the event run ID in `openLineageRunId`. The catalog and pinned mapping inputs MUST resolve event dataset identities and version facets to the exact known catalog versions and original native references. Use a catalog version ID in the version facet when no compatible native value exists. A generated job event MUST use an explicit time from its declared metadata input. Emit known consumed inputs only and retain input coverage in DDK alongside the event. An unresolved outcome MUST NOT generate a fabricated terminal event. A definition MUST NOT generate run evidence. Preserve partial lifecycle coverage and evidence omitted by the standard mapping with their original scope and result.

<a id="DDK-CATALOG-010"></a>
### DDK-CATALOG-010 — Catalog change analysis

An impact analyzer claiming catalog coverage MUST compare exact definition revisions, declared relationships, supported access, and requested policy rules for the loaded products. It MUST identify affected known consumers and check obligations and distinguish changes requiring computation, requalification, or metadata regeneration. A consumer or evidence scope outside the loaded inventory MUST remain explicitly unresolved.

Recipe titles, notes, and contextual links affect documentation and applicable reader checks. A contextual endpoint alone does not establish a computation dependency. If the same dataset is also a real input, retain the stronger input obligations. A change to a scoped extension requires metadata regeneration; unknown domain effects MUST remain unresolved rather than becoming a blanket computation invalidation.

Changes to a selected relationship profile's provenance or its declaration assessments MUST remain visible even when the relationship declarations are unchanged. Link those changes to the relationships actually assessed and their known readers. Require metadata regeneration and applicable reader checks, retaining unresolved domain effects without inferring a computation dependency.

Public filtering MUST retain permitted profile identity and redacted source provenance for comparison. Withheld assessments and consumer coverage MUST remain explicitly unknown; they MUST NOT become an empty, completed scope or fabricated reader dependencies. When catalogs or projects declare imported peer catalogs ([DDK-CATALOG-015](#DDK-CATALOG-015)), impact comparison MUST include `peer-catalog` and `peer-dataset` nodes and propagate peer lock, dataset schema, and concept changes along cross-catalog relationships and recipe inputs to downstream obligations (`computation-review`, `consumer-rebind`, `metadata-regeneration`, and `requalification`).

<a id="DDK-CATALOG-011"></a>
### DDK-CATALOG-011 — Recipe SQL binding

When `catalog.recipes` is requested, the catalog producer MUST validate each recipe's SQL through an explicitly selected DocSpec executable (`--docspec`) without opening production data payloads, and report one result per recipe. Without `--docspec`, the group is `not_run` (`ADAPTER-CAPABILITY-MISSING`). A recipe whose `dialect` is not `datafusion`, or whose declared inputs use an ODCS shape that cannot map to Arrow, MUST report `unknown` (`CATALOG-RECIPE-SQL-UNSUPPORTED`).

For each `datafusion` recipe, DDK MUST:

- **Synthesize zero-row inputs.** Map each declared input's effective ODCS schema recursively (including `object` structs, `array` lists, temporal types, integers, decimals/floats, booleans, strings, and binary) to an Arrow schema and write a zero-row Parquet file in bounded scratch.
- **Bind parameters.** Bind `$1`..`$n` positional parameters against `parameterOrder` and `$name` named parameters against `parameters.properties` using deterministic sample values conforming to the recipe's JSON Schema; `?` and `:name` placeholders, or undeclared parameter references, MUST fail with `CATALOG-RECIPE-PARAMETERS`.
- **Plan and execute zero-row job.** Run `docspec prepare-job` (enforcing cross-family implicit-cast refusal, table/column resolution, and single-query projection shape) followed by a zero-row `docspec job` run so DataFusion optimizer faults that schema-only planning misses are caught (`CATALOG-RECIPE-TABLE`, `CATALOG-RECIPE-COLUMN`, `CATALOG-RECIPE-TYPE`, `CATALOG-RECIPE-SQL-SHAPE`).
- **Compare declared result schema.** When the recipe names a `resultDataset`, compare the inferred output schema recursively through object fields and array items against that dataset's effective ODCS properties (`integer` satisfies `number`), failing on mismatches with `CATALOG-RECIPE-RESULT`.
- **Record native evidence.** Record the retained native preparation and zero-row job receipts (`path` and `sha256`) and the DocSpec tool identity (`id`, `version`, `distributionSha256`) in `report.metadata["recipeBindings"]` and in the catalog's `adapters`.

<a id="DDK-CATALOG-012"></a>
### DDK-CATALOG-012 — DocSpec job productions

A project MAY declare an artifact of kind `job` (`schemas/0.1/job.schema.json`). It names a `specVersion`, its `id` and `version`, a relative `jobSpec` path to a DocSpec `JobSpec` JSON document (whose optional `id`, if present, MUST match `id`), `inputs` and `outputs` mapping JobSpec input/output names to catalog dataset references (partitioned with optional `outOfCatalogInputs` / `outOfCatalogOutputs`, or failing with `CATALOG-JOB-SPEC-MISMATCH`), optional `steps` mapping JobSpec step names to catalog recipe identifiers, and optional `qualityQueries` mapping named zero-counter SQL queries in `JobSpec.queries` to ODCS quality rules on output datasets.

Each admitted job is one catalog production (`kind: "job"`). Its definition record is the JobSpec bytes, its inputs and outputs are the mapped datasets, and `steps` preserves the JobSpec step order (`id`, `kind`: `"sql"` when materialized else `"view"`, and `sqlSha256`; a step that runs a DocSpec catalog function has `kind: "function"` and the `function` name instead, and MUST NOT map to a recipe). When `steps` maps a step to a catalog recipe, the step's SQL bytes MUST equal the recipe's SQL bytes (`CATALOG-JOB-STEP-MISMATCH`). When `catalog.jobs` is requested with `--docspec`, DDK runs `prepare-job` and a zero-row `docspec job` over synthesized zero-row Parquet inputs for the whole JobSpec and compares mapped output schemas against their ODCS declarations. A JobSpec that declares `functions` is planned with `prepare-job` only, because a check MUST NOT run project programs. Without `--docspec`, any job with unmapped steps leaves a required `catalog.jobs` check `not_run` (`ADAPTER-CAPABILITY-MISSING`).

A bounded, direct `JobResult`, or managed DocSpec run MAY name a job production. It binds only when `job_id` matches the job's `id`, `job_spec_sha256` matches the pinned request digest (and exact JobSpec SHA-256 when run directly from the JobSpec; mismatches fail with `CATALOG-JOB-SPEC-MISMATCH`), and the pinned request preserves the job's input names, ordered steps (SQL, parameters, materialization), outputs, and queries (allowing only input paths/versions, output paths, and scratch paths to differ; other drift fails with `CATALOG-NATIVE-RECEIPT`). A run's `functions` record the catalog functions DocSpec used: name, version, kind, code fingerprint (`sha256`), the author's `repeatable` statement, and the steps, outputs and queries that used each one. `repeatable` is a declaration, not a verified fact. A run binds only when every completed function step names the function version that ran it, and, when the JobSpec pins every function, only when each fingerprint is one of those pins (`CATALOG-NATIVE-RECEIPT`). Function folders may move between the JobSpec and the pinned request; their pins may not change. Observed input and output files populate representation `byteSize` and `rowCount`. When `qualityQueries` is declared on a succeeded run, DDK verifies each query's SQL bytes against the deterministic ODCS zero-counter lowering (`ddk.odcs_sql_counters.compile_odcs_quality_counters`) and binds `0` violation counts as executed `docspec` checks satisfying `catalog.qualification` without re-scanning output Parquet files (`> 0` fails with `CATALOG-QUALITY-FAILED`).

<a id="DDK-CATALOG-013"></a>
### DDK-CATALOG-013 — Knowledge-graph export

`--export graph` writes `discovery.graph.jsonld`, and `--export graph.ttl` writes the same graph as Turtle. The graph is the unchanged DCAT 3 document of DDK-CATALOG-008, derived only from the admitted catalog, plus these statements:

- **PROV-O.** Each exact version is a `prov:Entity`. Each observed run is a `prov:Activity` that `prov:used` its input versions and generated its output versions (`prov:wasGeneratedBy`), with its times and a `prov:qualifiedAssociation` to the production it ran. Each production is a `prov:Plan`. A definition MUST NOT produce an activity, because a declared production is not evidence that anything ran (DDK-CATALOG-009).
- **Origin.** A dataset's `origin` becomes `prov:wasAttributedTo` an agent typed with a concept from the DDK origin scheme. A `prov:qualifiedAttribution` to that agent is typed `ddkv:evidence-declared`, because DDK verifies no origin.
  - A model with a complete method record is a `prov:SoftwareAgent`, identified by its version and configuration digest.
  - When the origin evidence is `unknown` (an incomplete record, or `derived`), the agent names only the origin, and the attribution is also typed `ddkv:outcome-unknown` and carries the reason as `rdfs:comment`.
  - A `spot_checked` or `reviewed` state is a `prov:Activity` that used the dataset, associated with a `prov:Person` when a reviewer is named. Every review state is also a `dcat:theme`.
  - A declared method column is `ddkv:methodColumn`, with an agent for each value the column declares, labelled with the value and typed with the origin it maps to.
- **DQV.** Each check is a `dqv:QualityMeasurement` `dqv:computedOn` the version it binds to, `dqv:isMeasurementOf` its rule as a `dqv:Metric`, and attributed to its evaluator. Its `dqv:value` is the check status string literal (`passed`, `failed`, `unknown`, or `not_run`), its `ddkv:outcome` is the corresponding concept from the DDK check-outcome scheme, and its `dcterms:type` is a concept from the evidence-strength scheme: `executed` only with a retained native report. `unknown` and `not_run` MUST stay distinct.
- **VoID.** Each relationship is a `void:Linkset` from its source dataset to its local target dataset, imported peer dataset (`void:objectsTarget <peer_dataset_id>`), or the external identifier it keeps, with the relationship identifier as `void:linkPredicate`, its meaning as `dcterms:description`, and its cardinality, scope, null handling and match rule as SKOS concepts under `dcterms:type`.
- **SKOS and descriptions.** Roles, statuses and layer names are `dcat:theme` concepts; statuses and layers form schemes under the catalog identifier. A layer name is the `layer` field, or the folder of the alias when the field is absent. A missing role is the concept `not stated` in a role scheme under the catalog identifier. A dataset's description is `dcterms:description` and its row meaning `skos:definition`. Each field, nested and array-item fields included, is described under the dataset-scoped predicate DDK-CATALOG-014 maps it to: its type, its path as label and its dataset. Those nodes define the predicates the mapped rows use, and let a query find which datasets have a field. Its description is `skos:definition`, and a `canonicalUrl` it names is only `rdfs:seeAlso`; the graph says nothing about that IRI itself.
- **Products.** Each product is a `dcat:Resource` that conforms to ODPS, with its output datasets as `dcterms:hasPart` and its inputs as `dcterms:requires`.
- **Concepts.** Each concept of DDK-CATALOG-004 is a `skos:Concept` in the catalog's glossary scheme, typed under `dcterms:type` with its `ddkv:ConceptKind` (`ddkv:concept-kind-identifier` or `ddkv:concept-kind-attribute`). It carries its definition, `skos:exactMatch` and `skos:closeMatch` links, and its canonical URLs as `rdfs:seeAlso`. Each field that carries a concept is `rdfs:subPropertyOf` it.
- **Candidate joins.** A dataset may carry a concept that another local or imported peer dataset keys its rows by, with no relationship between the two. For local pairs where some other declared relationship already joins on that concept, and for cross-catalog `identifier` concepts shared by concept IRI or `exactMatch` URI with a keyed peer dataset, the graph adds a `ddkv:CandidateLinkset` from the first dataset (`ddkv:subjectsTarget`) to the second (`ddkv:objectsTarget`), typed `ddkv:evidence-inferred` and carrying the concept's `ddkv:ConceptKind` under `dcterms:type`, with the concept as its `dcterms:subject`. It is not a `void:Linkset`, uses `ddkv:subjectsTarget` and `ddkv:objectsTarget` rather than VoID's `void:Linkset`-domained predicates, and has no link predicate, because nothing declares or maps those links; it is never counted as a relationship. The joined-on requirement keeps out value types no relationship joins on, but not a date some relationship does join on, which `ddkv:concept-kind-attribute` distinguishes from identifier candidates. The number of candidates grows with carriers times keyed datasets per concept, not with every pair of carriers.

Identifiers are the catalog's own; new nodes take stable identifiers derived from them, with no blank nodes, so identical inputs give identical bytes. DDK terms are `urn:ddk:vocab:` IRIs defined in [vocab/ddk.ttl](../vocab/ddk.ttl). Its check-outcome and evidence-strength schemes are DDK's own; its other schemes restate enums defined in DDK schemas, and `ddkv:noMatch` records a negative match decision.

*Acceptance.* An independent JSON-LD reader MUST read the graph back. It MUST find the DCAT catalog and its datasets, count as many datasets, versions, relationships, checks and products as the catalog holds, and find every run, check, linkset and product edge read from the catalog records; otherwise the export fails with `CATALOG-GRAPH-VALIDATION`. This round trip checks serialization, such as an identifier the reader cannot resolve or a statement the context drops; it does not check the catalog's facts, which come from the same records. One parse covers the DCAT part too, and Turtle reuses it.

<a id="DDK-CATALOG-014"></a>
### DDK-CATALOG-014 — RML mappings

`--export rml` writes one YARRRML document per dataset, `rml/<alias>.yarrrml.yml`, derived from the effective ODCS definition, row identity and relationships. DDK writes mappings; it does not run them. A mapping re-expresses rows and declared relationships. Its views select declared fields, unnest declared arrays, number rows that have no key, join along declared equal-value relationships and split a declared match-decision table by decision; none aggregates or computes a value. A mapping that would need another filter, an aggregate or a computed value belongs in a DocSpec job, under ADR-015.

- **Exact versions and public disclosure.** A document binds its dataset to one exact version and reads that version's available Parquet or CSV file, Parquet first, into the version's named graph. A file path containing DuckDB glob metacharacters (`*`, `?`, or `[`) MUST NOT bind as a single exact version file and falls back to a template. With `--current-selection`, the selection binds versions as it binds DCAT's current versions (DDK-CATALOG-008). Without one, a dataset binds only when the catalog holds exactly one version of it; file order and observation time MUST NOT break a tie. A dataset with no bound file gets a template: it reads a placeholder file and names no graph, so it claims no version, and its header says why. In a public catalog, RML documents are emitted only for datasets whose key field paths are completely granted in `disclosed_paths`, projecting only disclosed fields and relationships whose endpoint paths are completely disclosed; datasets with withheld keys or definitions are omitted and recorded in `mappingLimits`, never emitting withheld column names or keyless `file_row_number` blank-node mappings. The report counts templates and withheld public datasets as mapping limits.
- **Sources and null preservation.** Each scalar property, method column, foreign-key link, array, join and match decision maps through a per-predicate DuckDB `query` view over the dataset's Parquet or CSV reader (`allow_quoted_nulls = false` on CSV) using ODCS `physicalName` when declared and collision-safe positional SQL aliases. Views filter SQL `NULL`s via `WHERE ... IS NOT NULL` before rows reach the RML materializer, so real SQL/Parquet `NULL`s are omitted while literal `"None"`, `""`, `"nan"`, `"NaT"` and `"<NA>"` strings survive intact under `na_values = \uffff`. Views render integers, numbers and booleans as text so keys name the same row in every mapping.
- **Rows.** The subject is an IRI template under the dataset identifier built from its first top-level key. A local dataset without one is numbered by file position: the Parquet reader's row number, or the read order of a CSV. Each row is then one blank node across every mapping of that document, labelled with a hash of the dataset and version so that no two datasets or versions share a node.
- **Values.** Each property maps to a predicate scoped to its dataset and path. Boolean, date, time and timestamp values carry their XSD datatypes; unbounded or 64-bit `integer` properties carry `xsd:long`, while `xsd:integer` is used only when `physicalType` (`int8`, `int16`, `int32`, `uint8`, `uint16`, `uint32`) or numeric `minimum`/`maximum` bounds restrict values to `[-2147483648, 4294967295]`, avoiding `float64` precision loss on 64-bit integers in Morph-KGC 2.10.0; `number` stays untyped, following DDK-DATA-003. A property that carries a concept is written once, under its own predicate; when that `identifier` concept declares `iriTemplate`, the mapping also emits `rdfs:seeAlso` to the templated external IRI (`{value}` substituted from the non-null field value). One statement per concept-bearing field, from a one-row `SELECT 1` source, makes that predicate `rdfs:subPropertyOf` the concept, so `?p rdfs:subPropertyOf <concept> . ?row ?p ?value` finds every carrier.
- **Row attribution.** A declared method column with valid enumerated origins maps each row `prov:wasAttributedTo` an agent under its dataset, named by the row's method value. This documents the convention; DDK does not check row values.
- **Nested values.** Object fields map through per-leaf views. Arrays of scalars unnest into non-null repeated values. Arrays of objects become item nodes named by position under their row for non-null elements (`__ddk_item IS NOT NULL`); the row-to-item link reads positions without unpacking leaf columns.
- **Links.** Every mapped relationship requires `scope` in `same_release` or `version_pair` (`declared` scope stays unmapped). When `nulls` is `skip` or `reject`, a relationship whose top-level source fields are the target's key maps directly to the target row's IRI, and so does one whose source is a scalar array of the target's key or a field inside an `array<object>` item (`<row_iri>:<array>:$(i0)` -> `<target_dataset_id>:row:$(t0)`), provided bound `same_release` endpoints share a release; when `target.catalog` names an imported peer dataset whose non-virtual `key` identity matches `target.paths` in order (`version_pair` scope), the mapping emits `<peer_dataset_id>:row:$(t0)...` directly from the local source table's non-null foreign-key projection without opening any peer Parquet or CSV file. Any other local equal-value relationship (including composite joins, non-key joins, and `nulls: "match"` via `IS NOT DISTINCT FROM`, while `nulls: "unknown"` stays unmapped) maps through a view that joins the two bound files in DuckDB within the relationship's scope.
- **Explicit IRIs.** Predicates, match-decision subjects and graphs are written as explicit IRI term maps, because readers that guess IRIs from the scheme read `urn:` constants as literals.
- **Match decisions.** An ODCS object MAY declare a match-decision column with the custom property `vendor: ddk`, `property: matchDecisions`. Its value is either the column name (when the object has exactly two valid outgoing relationships to keyed rows, taking the lower relationship identifier as subject) or `{column, left, right}` / `{column, relationships: [left, right]}` naming the exact pair when additional outgoing relationships exist. `same` maps to `skos:exactMatch`, `undecided` to `skos:closeMatch`, and `not_same` to `ddkv:noMatch`; it MUST NOT map to `owl:sameAs`. In W3C SKOS, `skos:exactMatch` and `skos:closeMatch` have `skos:Concept` as domain and range, so RDFS entailment types matched row IRIs as `skos:Concept` even though RML asserts no `rdf:type skos:Concept` triple directly; `skos:exactMatch` is symmetric and transitive whereas `skos:closeMatch` is symmetric and non-transitive (avoiding transitive cluster collapse across `undecided` pairs), and `ddkv:noMatch` is symmetric. DDK MUST NOT infer a decision table from a dataset's shape.
- **Not mapped.** These stay unmapped, each named in a comment in the document:
  - arrays of arrays, arrays without element definitions, and arrays or objects nested inside array items;
  - a source path with more than one array;
  - links to targets without a top-level key, external targets, and relationships with `nulls: "unknown"`;
  - relationships of `declared` scope, `same_release` links whose bound versions share no release, and joins with a template side;
  - `project_rule` relationships.

*Acceptance.* Morph-KGC MUST materialize the commerce example's exact versions from the generated mappings, each in its own named graph, and a SPARQL query MUST join orders to customers through the generated relationship predicate. Morph-KGC 2.10.0 uses `na_values = \uffff`, which each document states, preserving literal `"None"` and `""` strings while DuckDB `IS NOT NULL` predicates omit SQL nulls and `xsd:long` preserves 64-bit integers beyond $2^{53}$.

<a id="DDK-CATALOG-015"></a>
### DDK-CATALOG-015 — Cross-stack catalog federation

A project MAY declare imported peer catalogs under `catalog.imports.<alias>` with `{id, audience, lockSha256}`, pinning each peer's catalog identifier, audience (`local` or `public`), and exact `catalog.lock.json` SHA-256 digest without merging the peer's project files into its own inventory. Callers bind each alias to a published catalog directory (or externally pinned `CatalogArtifacts` capture) via `--peer-catalog <alias>=<dir>` or `peer_catalogs`.

- **Pinned binding and 4-valued outcomes.** Each bound peer MUST be verified through `load_catalog_artifacts` against its declared `lockSha256` and `audience`, and its `catalog.id` MUST equal `imports[alias].id`; any mismatch or undeclared supplied alias MUST fail in check group `catalog.imports` with `CATALOG-IMPORT-MISMATCH`. Omitting a declared `--peer-catalog` binding MUST NOT crash assembly: it MUST record a required `not_run` check (`CATALOG-IMPORT-UNBOUND`) on `catalog.imports` and dependent cross-catalog checks so the build remains `incomplete` when required.
- **Cross-catalog relationships and recipes.** A relationship whose `target` names `catalog: <alias>` MUST declare `scope: "version_pair"`; any other scope MUST fail with `CATALOG-CROSS-CATALOG-SCOPE`. Target dataset aliases, keys, and field definitions resolve against the bound peer's `catalog.ddk.json` (`datasets`, `identities`, and `extensions["urn:ddk:catalog:assembly"]["datasetDefinitions"]`). When a bound `public` peer withholds a target field path from `datasetDefinitions`, the relationship check MUST record `status: "unknown"` with `CATALOG-PEER-FIELD-WITHHELD`. Recipe `inputs` MAY map a SQL table alias to `{catalog, dataset}`; static SQL binding (`DDK-CATALOG-011`) resolves columns and nested types against the peer dataset's effective definition, and runtime binding (`resolve_query`, `resolve_relationship`) requires explicit cross-catalog `versions` mappings verified against the pinned peer.
- **Public disclosure and paired-view rewrite.** A `public` catalog MUST NEVER import a `local` peer (`CATALOG-DISCLOSURE-PEER-AUDIENCE`). When assembling a public view from a project whose imported `local` peer carries `urn:ddk:catalog:paired-public-view:1` and its verified paired public peer is supplied or discovered alongside it, `public_view` rewrites `imports[alias]` to `{id, audience: "public", lockSha256}` and rewrites cross-catalog relationship, concept, and recipe dataset aliases through `pairedView.datasets` (retaining only endpoints and paths disclosed by both policies), while withholding `imports[alias]` cleanly when the peer catalog ID is not granted in `identifiers`. `verify_catalog_pair` verifies the cross-catalog rewrite between the local and public views.

**Static public federation.** The optional [`ddk federation` command](federation.md) MUST verify each supplied public catalog against its registration, identity and lock before building a release. The `ddk-federation-pointer-v1` document selects a `ddk-federation-v1` manifest by URL, size and SHA-256. The manifest identifies member releases and provides DCAT 3 catalog membership, a downloadable graph distribution and VoID linksets for cross-catalog joins. A compact member pointer MAY advertise the federation through `federation.url`. This link MUST NOT select a different member release.

The `ddk-record-graph-v1` index covers uniquely bound, disclosed scalar equality keys on available public Parquet files in the selected releases. It MUST distinguish catalog declarations from supplemental federation links. A supplemental link MUST resolve both endpoints and conditions against the pinned public fields. Consumers MUST keep endpoint conditions attached to their original records in either direction. A declared route is evidence of a possible join only. See [offline conformance tests](../tests/test_federation.py).

**Refreshing public selections.** A profile MAY name reviewed `version_pair` relationships in `federatedImports` by source registration, target registration and relationship ID. Each such join MUST use the original ordered keys and endpoint conditions, resolve both public endpoints against the selected federation locks and carry `origin: "federation"`. This grants no authority to rebind the original catalog import. An [automatic refresh](federation.md#refresh-an-existing-federation) MUST refuse missing or changed joins, check records before selecting a changed candidate, and recheck member selections before the conditional write. A record check MAY read only the key and condition columns. It MUST then refuse a file that is not declared live and lacks a pinned SHA-256 or byte size, hold each pinned file to its byte size and to any footer digest or ETag that a catalog pins, and hold every file to one unchanged strong ETag for the whole read. It MAY repeat an interrupted read once against the same ETag. Its receipt MUST NOT describe that result as a digest check of the whole file. The receipt MUST record, for each checked link, the distinct keys on each side, the keys they share and the most rows that hold one key. A link with no shared key MUST fail. See [record check tests](../tests/test_federation_probe.py).

**Optional indexed reads.** A consumer MAY [index a declared equality join](federation.md#declare-a-join-once) separately from offline discovery. An endpoint's `select` list names additional disclosed scalar fields to retain. The index MUST preserve each matching occurrence by its member position in the ordered file list and its row within that file. It MUST bind both endpoints, their keys, conditions and file versions to the result. A failed or incomplete read MUST remain distinguishable from zero matches. See [partitioned join tests](../tests/test_indexed_join.py).

<a id="DDK-CATALOG-016"></a>
### DDK-CATALOG-016 — Runs from contracts

`ddk run PROJECT [TABLE ...] --output DIR --docspec PATH --limits FILE` builds a project's tables from their contracts ([ADR-018](architecture-decisions.md#adr-018--plan-and-start-a-build-from-contracts-with-ddk-run)). It writes one DocSpec job, starts it, and builds the catalog from its record. It MUST NOT compute, repair or drop a row itself. The project MUST pass [DDK-CLI-001](#DDK-CLI-001) `check` first.

**What a contract says.** A table is built when its ODCS object has a `build` custom property (`vendor: ddk`), which MAY be empty. Its output has the declared columns, cast to their declared types and sorted by primary key.

- A property's `transformLogic` is its SQL. The raw rows are named `raw`. A property without it uses the project's `run.columns` entry for its `logicalType`, where `{column}` is the raw column with the same name in lowercase. With no entry, that column is cast to the declared type.
- `build.where` filters the rows, and `build.group: true` groups by every column that is not an aggregate.
- `build.values` names SQL values worked out once for each raw row, such as a weight that several columns use. They become columns of `raw`.
- `build.join` names joins from the project's `run.joins` and fills in each one's `{parameters}`. A join has a `table` that this project also builds and an `on` condition. It is a `LEFT JOIN` whose rows take the join's name, or its `as` name, so that a join by code and a join by name can feed the same shared column definitions.
- `build.sql` is a path to a SQL file that replaces all of the above, and `build.from` lists the tables it reads.

A run builds each table after the tables it reads. An unknown setting, join, parameter or table, a cycle, a type with no exact cast, or a contract rule that DDK cannot lower to SQL MUST stop the run before DocSpec starts.

**The reader.** `run.reader` is the project's program for opening files. DDK starts it once in the project's folder, with a time limit and limited output. It gets JSON on standard input: `downloads` (a folder it may keep files in), `refresh`, and `files`. Each file has its `table`, the contract's `server` entry, and `read`: the `read` custom property of the contract, overridden by the server's. It answers on standard output with `{"files": [{"path", "record"}]}` in the same order. Each `path` is a Parquet file whose column names are lowercase, and `record` is its account of the download, kept as `data/TABLE.downloads.json`. A failure, a timeout or a missing file MUST stop the run (`CATALOG-RUN-READER`). DDK opens no publisher file and ships no reader. The reader and `run.functions` run with the permissions of the person who starts the run.

**Rules that list rows.** Some mistakes can only be seen by comparing rows, such as a count that does not fit the years around it, a place that is missing, or a name under another place's code. An object's ODCS `quality` MAY hold a standard SQL check that counts such rows, which any ODCS tool can run, with a note that lets DDK show them:

- `type: sql`, `mustBe: 0` and a `query` of exactly this shape: `SELECT COUNT(*) FROM (ROWS) AS wrong_rows`. `ROWS` is a query that lists each wrong row. `{object}` or `${object}` is the table itself.
- A `customProperties` entry with `vendor: ddk`, `property: wrongRows` and a `value` of `{"from": [...]}`, which names the other tables that the query reads. The run builds them first. A rule with this entry and another shape MUST be refused.

When such a rule fails, the report MUST show the rows it found (`CATALOG-RUN-ROWS`), up to 200 for each rule, beside the count of them all. The columns that the query selects are what the report shows, so a project MUST NOT select personal data. A row that looks wrong and is right needs an answer: keep the answers in a table with its own contract, name it in `from`, and leave the answered rows out in the query. DDK keeps no list of exceptions itself.

**What a rule counts.** A value in a rule is compared in its column's type.

- `duplicateValues` counts the different values, or combinations of values, that more than one row has: `a, a, a, b` has one. Rows with a blank in one of the columns are left out. A percentage is that count as a share of all rows.
- `invalidValues` counts the values that break `validValues` or `pattern`. A blank is never invalid. An entry that the column cannot hold, such as `N/A` for a whole number, matches nothing.
- `minimum`, `maximum`, their exclusive forms, `multipleOf`, the length and item limits, `pattern`, `uniqueItems` and `enum` are checked, also on the fields of an object column. `multipleOf` a fraction needs an integer or decimal column.
- `format` and the options that only describe a type are not checked. Every other option, a rule on the items of a list, and `text` and `custom` rules are reported as rules that DDK cannot check, which stops the run.

**Numbers DocSpec cannot compare.** A Parquet file's lowest and highest values leave NaN out, and DocSpec can then read NaN as another number. A reader's file or a finished table with NaN in a column of floats MUST fail the run (`CATALOG-RUN-NAN`); a blank is `NULL`. DDK does not look for NaN in the files of a job that it did not start. A finished table whose decimals or 32-bit floats differ from the declared type MUST fail too (`CATALOG-RUN-TYPE`).

**The previous tables.** `--previous DIR` names a folder with the `TABLE.parquet` files that readers have now. Every table in the run then MUST set `build.compare`, a list of the columns whose every combination is compared alone, or an empty list for the table as a whole. After the job, each table with a previous file is compared as [DDK-IMPACT-005](#DDK-IMPACT-005) says, with the default tolerances, and a finding MUST fail the run like a broken rule. A table with no previous file is reported as `not_run`. A folder with no file for any table, or the run's own output folder, MUST be refused (`CATALOG-RUN-PREVIOUS`). `--accept` takes a list of expected differences for one table, found by its `base` fingerprint. A list for any other file MUST stop the run before DocSpec starts (`CATALOG-RUN-ACCEPT`).

**The result.** Every contract rule becomes a DocSpec query over the written file. A rule's comparison (`mustBe`, `mustNotBe`, `mustBeGreaterThan`, `mustBeGreaterOrEqualTo`, `mustBeLessThan`, `mustBeLessOrEqualTo`, `mustBeBetween`, `mustNotBeBetween`, both ends of a range included) and its `unit` (`rows` or `percent`) are followed as written, or the rule is reported as one that DDK cannot check. Several comparisons in one rule must all hold, and a rule with none means `mustBe: 0`. A percentage is the share of all the table's rows. In a `sql` rule the query returns the number itself, so its `unit` is only a label. It MAY return true or false for `mustBe: true` or `mustBe: false`. The job is a job production, and its run MUST bind under every rule of [DDK-CATALOG-012](#DDK-CATALOG-012). Raw files are `outOfCatalogInputs`, so the run's input coverage stays `unknown`. Blanks in a `primaryKey` column that is not `required` are counted and reported as a warning (`CATALOG-RUN-BLANK-KEY`), and MUST NOT fail the run. If a rule is broken (`CATALOG-QUALITY-FAILED`) or a table or one of its files has no rows (`CATALOG-RUN-EMPTY`), the run MUST fail, write no catalog and move the run's tables from `data/` to `failed/`. The report counts the rows read from each file, the rows kept, and the rows that each named join found no match for. A run replaces earlier output for the tables it builds. It has no schedule, retries, publishing or release selection.

### 19.1 Layered maps (informative)

A layered map keeps retained originals, source records, resolved entities, and products in separate projects. An aggregator root imports every layer while each layer also imports its lower neighbour; DDK-REF-002 loads each layer once. DDK-POLICY-006 keeps the layer direction checkable under that flat root, and DDK-CATALOG-003 `origin` separates publisher assertions from project and model derivations. The [layered example](../examples/layered/README.md) shows these together. [WP-15](implementation-plan.md#wp-15--layered-data-map-extensions-specified-not-implemented) tracks the layered data-map extensions, including implemented DocSpec recipe gating and job productions alongside remaining open items.

<a id="references"></a>
## 20. References

### 20.1 Normative references

- [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119): requirement keywords.
- [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174): uppercase keyword interpretation.
- [RFC 8259](https://www.rfc-editor.org/rfc/rfc8259): JSON.
- [RFC 6901](https://www.rfc-editor.org/rfc/rfc6901): JSON Pointer.
- [JSON Schema Draft 2020-12](https://json-schema.org/draft/2020-12): DDK shapes and parameters.
- [JSON Schema Draft 2019-09](https://json-schema.org/draft/2019-09/schema): the pinned ODCS schema's dialect.
- [ODCS 3.2.0](https://github.com/bitol-io/open-data-contract-standard/tree/v3.2.0), its [pinned schema correction](https://github.com/bitol-io/open-data-contract-standard/commit/448f7b93329ece7827897d7dd51e827a3e279460), and the [vendored schema](../vendor/odcs/3.2.0/odcs-json-schema.json). The draft intentionally uses this development revision; it is not byte-identical to the published tag.
- [ODPS 1.1.0](https://github.com/bitol-io/open-data-product-standard/tree/v1.1.0) and its [pinned schema](../vendor/odps/1.1.0/odps-json-schema-v1.1.0.json).
- [DCAT 3](https://www.w3.org/TR/2024/REC-vocab-dcat-3-20240822/) and [JSON-LD 1.1](https://www.w3.org/TR/json-ld11/).
- [PROV-O](https://www.w3.org/TR/prov-o/), [SKOS](https://www.w3.org/TR/skos-reference/), the [Data Quality Vocabulary](https://www.w3.org/TR/vocab-dqv/) and [VoID](https://www.w3.org/TR/void/), with [RDF 1.1 Turtle](https://www.w3.org/TR/turtle/): the graph export (DDK-CATALOG-013).
- [RML](https://kg-construct.github.io/rml-core/spec/docs/) and [YARRRML](https://rml.io/yarrrml/spec/): the mapping export (DDK-CATALOG-014).
- [OpenLineage 1.55.0](https://github.com/OpenLineage/OpenLineage/tree/1.55.0), the [event schema](../vendor/openlineage/1.55.0/OpenLineage.json), and the [version facet](../vendor/openlineage/1.55.0/DatasetVersionDatasetFacet.json).
- [Substrait](https://substrait.io/spec/specification/) for the plan format version selected by the qualified adapter.
- [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html) for DDK artifact version syntax.
- [YAML 1.2.2](https://yaml.org/spec/1.2.2/): optional YAML syntax, restricted by Section 4.

### 20.2 Informative references

[Research and references](references.md) records specific upstream versions, licenses, documented capabilities, and links for Data Contract CLI, Frictionless, dlt, Substrait, DataFusion, pytest, CUE, and W3C specification guidance. The adapter profiles record which behaviors remain proposed or unverified.

[Morph-KGC](https://github.com/morph-kgc/morph-kgc) 2.10.0 (Apache-2.0) is the RML engine that DDK-CATALOG-014's acceptance runs; DDK does not depend on it.
