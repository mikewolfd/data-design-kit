# Arrow declaration and fixture profiles

`urn:ddk:odcs:arrow-declaration:2` maps explicitly selected ODCS declarations to
Arrow schemas and converts small fixture literals without losing representable
values. It is an opt-in declaration and fixture profile. It does not qualify
DocSpec execution, managed reads, whole-data constraints or publication.

The pinned [ODCS schema](../vendor/odcs/3.2.0/odcs-json-schema.json) owns document
shape and option names. The mapper validates that shape using the offline
registry, preserves the input declaration and inserts no schema defaults. In
particular, the schema's integer `i32` default and the inconsistent `i32` default
annotation under number format do not select physical types. Number formats in
this schema are `f32` and `f64`; `precision` and `scale` are not valid number
options. Version 3 below uses explicit canonical physical types for decimals;
native execution and observed-value qualification remain separate capabilities.

The existing `urn:ddk:odcs:arrow-scalar:1` remains the default for the existing
SQL preparation and fixture paths. It retains its original scalar spellings and
nullable fixture behavior. Nonempty logical options now refuse in that profile,
so an authored `i32` no longer silently becomes `Int64`. Selecting the recursive
profile does not change the meaning of an old result or implicitly enable a
native execution profile.

## Supported declarations

| ODCS declaration | Declared Arrow representation and fixture meaning |
| --- | --- |
| `string` | `Utf8`. Unformatted strings remain strings. `password`, `email`, `uuid`, `uri`, `hostname`, `ipv4` and `ipv6` retain text and require separate format validation. `byte`, `binary` and unrecognized formats refuse; no encoding is guessed. |
| `integer` with explicit format | `i8`, `i16`, `i32`, `i64`, `u8`, `u16`, `u32` and `u64` retain exact signedness and width. Missing format and `i128`/`u128` refuse. Boolean, string and out-of-range fixture values refuse. |
| `number` with explicit format | `f32` or `f64` selects that exact float width. Fixture conversion refuses nonfinite values and any rounding, including inexact decimal literals. Missing format refuses. |
| `boolean` | `Boolean`; only literal booleans or allowed nulls. |
| `date` | `Date32`. Fixture strings use `yyyy-MM-dd`, with a four-digit common-era year and a valid calendar date. An omitted format uses this explicitly selected fixture rule; other date formats refuse. |
| `timestamp` | Explicit `timezone` and a supported format are required. Supported bases are `yyyy-MM-dd HH:mm:ss` and `yyyy-MM-dd'T'HH:mm:ss`, optionally followed by `.SSS`, `.SSSSSS` or `.SSSSSSSSS`. The last form uses nanoseconds; the others use microseconds without rounding. |
| Timestamp with `timezone: true` | Requires a supported format ending in `XXX` and an explicit `defaultTimezone` of `UTC`, `Etc/UTC` or `+00:00`. Fixture offsets must be `Z` or `+00:00`. No nonzero offset conversion or timezone inference occurs. |
| Timestamp with `timezone: false` | Requires a format without an offset and no `defaultTimezone`; retains an unzoned timestamp. |
| `time` | Requires explicit `timezone: false`, no `defaultTimezone`, and `HH:mm:ss` with the same optional fraction widths. Uses `Time64` microseconds or nanoseconds. Zoned times refuse. |
| `object` | Ordered `Struct` children from explicit, nonempty `properties`; child names remain exact. Empty structs and zero-column datasets lack an exact Parquet fixture path here and refuse. |
| `array` | `List` with an explicitly declared `items` type and canonical `element` item name. Parent, item and nested child nullability remain independent. A different explicitly authored item name refuses. |
| `map`, `vector` | Unsupported in this declaration profile. Every supplied option remains explicitly unsupported in coverage. |

Temporal conversion uses integer units, including dates before the Unix epoch.
Invalid calendar/clock fields, leap seconds, incorrect fraction widths, unsupported
offsets and values outside the Arrow integer range refuse. The original request
retains source spelling; the Arrow value represents the declared calendar value
or instant. Converting a timezone or normalizing arbitrary timestamp strings is
outside this profile.

An explicit `physicalName` must equal the modeled name. An explicit `physicalType`
must match the selected canonical primitive Arrow spelling. Opaque SQL type
strings, composite type strings and decimal declarations need a separate mapping
with a named source dialect; this profile does not parse or guess them. It emits
no invented native field IDs. Passing these declaration checks does not admit a
native snapshot or establish the schema actually emitted by an engine.

## Nulls, missing members and validation

Property `required` determines declared Arrow nullability. Object
`logicalTypeOptions.required` lists member names whose presence must be checked;
it does not make those members non-null. String lengths/patterns/formats, numeric
bounds/multiples, temporal bounds, object property bounds/presence, array
length/uniqueness and authored enum/key/quality rules remain explicit
`validation-needed` obligations with status `unknown`. No mapping entry claims
that these data rules ran. Actual checks use the maintained Data Contract CLI or
the supported native evaluator; unsupported required checks must prevent overall
acceptance.

The inventory also retains property `customProperties` entries named `enum`,
root `ddk.rowIdentity` custom properties, and each schema/property relationship,
including relationships on nested fields and list items. Each entry retains the
original object, ordered index in `facet`, structured field/item `path`, and
`scope` (`schema` or `property`). These entries remain `unknown` and
`validation-needed`; they do not imply that a downstream evaluator supports or
has run the check. Legacy enum precedence and JSON-string interpretation stay
with `definitions.enum_values`. Identity declaration checks and relationship
resolution stay with their maintained owners. Repeated declarations, malformed
legacy values and unavailable relationship targets remain visible for those
owners to assess; the mapper neither resolves nor discards them.

New-profile fixtures preserve `null`, `[]`, `[null]` and nested nullability.
Ordinary Arrow struct fields cannot distinguish an absent member from a present
null member. Missing modeled members therefore refuse, even when nullable,
instead of becoming invented nulls. Extra members also refuse. A source that
needs absence semantics must supply its existing explicit presence information
as modeled data before Arrow conversion. This mapper does not create a new
presence format or silently fill values.

## Invocation and evidence

### Observing managed output schemas

`urn:ddk:metadata:arrow-odcs:2` reuses this declaration mapper to compare retained
Arrow schema metadata to a captured ODCS declaration. It is selected explicitly
per output dataset through `assemble_catalog(managed_schema_profiles=...)`.
The original managed definition identity retains that selection. The existing
managed interpreter remains the default and is not broadened implicitly.

The observer preserves ordered field paths and exact observed types and
nullability. A wrong known type, nested shape, field order, unit, zone or list
item name fails. An unsupported declaration or native field-ID convention stays
unknown; there is no fallback to the old interpreter or SQL type inference.
Nullable supply for a required field retains a required-value obligation.
Nonnullable supply satisfies that field's nullability fact. Other authored value
obligations remain unknown until their maintained owner supplies exact evidence.
Metadata interpretation reads no rows and does not itself accept or select a
native candidate. [Observer tests](../tests/test_arrow_observation.py) use
independently constructed Arrow schemas to exercise these distinctions.

### Declaring fixtures

`arrow_schema(dataset, profile=DECLARATION_PROFILE)` returns the declared schema
and per-facet coverage. `map_declaration` captures the declaration once and shares
it between schema construction and fixture conversion. PyArrow is injected only
when constructing physical fixture tables; core mapping imports no engine.

An explicitly invoked `fixture-files` request can select the new profile with
`mappingProfile: "urn:ddk:odcs:arrow-declaration:2"`. The result identifies that
profile, scopes success to `fixture-materialization-only`, records
`dataValidation: "not_run"`, and retains every input's `mappingCoverage` and
`validationObligations`. The ordinary scalar request retains its previous
receipt shape. Frictionless intake and dlt staging retain their existing,
separately bounded flat profiles; this selector does not broaden either one.

The focused [conformance cases](../tests/test_arrow_declarations.py) read real
Parquet outputs with independent expected types and values, exercise each pinned
option category, retain pending enum/identity/relationship declarations through
fixture materialization, refuse lossy and ambiguous values, and pass a deliberately bad
minimum value to the maintained evaluator. That evaluator must detect the
violation even though fixture materialization succeeds. Native canonicalization
can widen small integers or change unsigned types; these Parquet checks do not
establish end-to-end DocSpec type preservation. A native profile requires its own
observed-schema and value evidence.

The declaration profile bounds recursive depth and total fields. These are
metadata bounds, not a whole-process memory claim or support for bulk fixture
generation. Ordinary dataset processing belongs to the maintained runtime.

## Exact physical types in version 3

`urn:ddk:odcs:arrow-declaration:3` extends version 2 with the explicit physical
types below. Select it explicitly. Existing declarations keep their original units.
The corresponding managed schema observer is `urn:ddk:metadata:arrow-odcs:3`.
It uses the same declaration mapper and records that profile in the original
managed definition and each output's interpretation evidence.

| Declaration | Exact representation |
| --- | --- |
| `logicalType: number`, `physicalType: decimal128(P,S)`, no `format` | Arrow Decimal128 with precision `P` from 1 through 38 and scale `S` from 0 through `P`. |
| `logicalType: number`, `physicalType: decimal256(P,S)`, no `format` | Arrow Decimal256 with precision `P` from 1 through 76 and scale `S` from 0 through `P`. |
| `logicalType: string`, `logicalTypeOptions.format: binary`, `physicalType: binary` or `large_binary` | Arrow Binary or LargeBinary, respectively. |
| The same binary declaration with `physicalType: fixed[N]` | FixedSizeBinary of exactly `N` bytes, from 1 through 65536. |
| `logicalType: string`, `physicalType: large_string` | LargeUtf8 with 64-bit offsets. The same text formats and validation rules apply as for Utf8. |
| `logicalType: array`, `physicalType: large_list`, explicit `items` | LargeList with 64-bit offsets. The item name stays `element`. |
| `physicalType: "null"` alone, with `required` false or absent | Arrow Null. Every value must be null. Omit `logicalType`, type options and children. A nullable string still has type Utf8. |
| `logicalType: timestamp`, explicit format and zone options as above, and `physicalType` of `timestamp[s]`, `timestamp[ms]`, `timestamp[us]` or `timestamp[ns]` | Seconds, milliseconds, microseconds or nanoseconds. The unit must hold every fractional digit in the format. |

For example, `yyyy-MM-dd HH:mm:ss.SSS` with `timezone: false` and
`physicalType: timestamp[ms]` stores unzoned milliseconds. Omitting
`physicalType` keeps the version 2 microsecond mapping for that format.
Arrow can represent seconds exactly. The Parquet fixture writer refuses
`timestamp[s]` because writing it would change the unit to milliseconds.

Omit `physicalType` for ordinary List, Struct, Time64 and format-derived
Timestamp fields. For example, declare a Struct with `logicalType: object`
and `properties`. A redundant `physicalType: Struct` produces
`DATA-ARROW-UNSUPPORTED`. The mapping coverage identifies the field path,
the offending key and the correction. The observer reports `unknown` for
unsupported declarations and `failed` for a known type mismatch.

These are case-sensitive canonical spellings under this selected profile.
SQL spellings such as `DECIMAL(38,2)`, leading-zero parameters, omitted binary
widths, negative scales and a decimal combined with a float `format` remain
unsupported. The profile inserts no ODCS defaults and parses no SQL dialect.

Decimal fixture values must be Python integers or exact `Decimal` values,
including numbers from DDK's exact JSON reader. Conversion checks precision
and scale using the decimal digits, independently of ambient decimal context.
Floats, strings, nonfinite values, negative zero, overflow and values requiring
rounding refuse. Binary fixture values must be raw Python bytes of the declared
width. JSON fixture files therefore cannot express binary bytes through this
interface; base64 and hexadecimal strings are not decoded implicitly. Actual
Arrow observations can carry binary fields directly.

The added types work recursively inside the same list and struct mapping.
Decimal bounds, string length/pattern rules, required values and every other
data obligation remain separate from physical interpretation. A schema pass
does not run those rules. Tests in [test_exact_arrow_types.py](../tests/test_exact_arrow_types.py)
compare independent Arrow types and retained Parquet values, including repeated
nested values, nulls and empty arrays. Wrong width, precision or scale fails
observation without casting the data.
