import { useEffect, useId, useRef, useState } from 'react';
import type {
  CatalogDataset,
  CatalogSnapshot,
  CatalogSummary,
  CatalogVersion,
  CatalogRecipe,
  QueryRequest,
  QueryResult,
  ExactBinding,
  ExactValue,
} from '../domain/types';
import { request, readText } from '../lib/client';
import {
  downloadJson,
  jsonInput,
  objectOf,
  pathLabel,
  shortId,
  safeLink,
  textValue,
  titleOf,
  words,
} from '../lib/display';
import { Badge, Facts, Notice, Raw, RecordLink, Section, BlankValuesHelp } from './Primitives';
import { enumLabel, formatLabel, isRecordResource } from '../lib/content';
import { getSnapshotIndex } from '../lib/snapshot-index';
import {
  otherStackOccurrencesForConcept,
  type CrossStackOntology,
} from '../lib/ontology';
import { ResultTable } from './DataPanel';
import { EvidenceRecord } from './EvidenceRecord';
import { exactEqual } from '../domain/exact';
import { Cautions } from '../features/dataset-context';
import { publisherMetadata } from '../features/publisher-metadata';
import {
  ResultContext,
  queryExport,
  queryResultMatches,
  resultCaption,
} from '../features/resource-details';

function RelationshipAssessment({
  snapshot,
  relationshipId,
  external,
}: {
  snapshot: CatalogSnapshot;
  relationshipId: string;
  external: boolean;
}) {
  const assembly = objectOf(snapshot.catalog.extensions?.['urn:ddk:catalog:assembly']);
  // Public disclosure and an explicit assessment scope take precedence over individual rows.
  const disclose =
    snapshot.audience === 'local' && !Object.hasOwn(assembly, 'relationshipAssessmentScope');
  const profile = objectOf(assembly.relationshipProfile);
  const identity = objectOf(profile.identity);
  const matches =
    disclose && Array.isArray(assembly.relationshipAssessments)
      ? assembly.relationshipAssessments
          .map(objectOf)
          .filter((row) => row.relationship === relationshipId)
      : [];
  const assessment = matches[0];
  const status = assessment?.status;
  const reason = assessment?.reason;
  const usable =
    matches.length === 1 &&
    profile.scope === 'declaration-support-only' &&
    typeof identity.id === 'string' &&
    !!identity.id &&
    typeof identity.version === 'string' &&
    !!identity.version &&
    assessment.scope === 'declaration-support-only' &&
    exactEqual(assessment.profile, profile.identity) &&
    (status === 'supported' || status === 'failed' || status === 'unknown') &&
    typeof reason === 'string' &&
    !!reason.trim() &&
    (assessment.externalExistence === undefined || assessment.externalExistence === 'not_assessed');
  const label = usable && typeof status === 'string' ? enumLabel(status) : 'Unknown';
  const explanation =
    usable && typeof reason === 'string'
      ? reason
      : matches.length > 1
        ? 'Multiple assessments identify this relationship; no single assessment is established.'
        : 'No usable matching-rule assessment is supplied for this relationship.';
  return (
    <>
      {disclose && (
        <div className="relationship-assessment muted">
          <p>Matching rule assessment: {label}</p>
          <p>{explanation}</p>
        </div>
      )}
      {external && (
        <p className="muted">
          {usable && assessment.externalExistence === 'not_assessed'
            ? 'Whether this external target exists has not been assessed.'
            : 'Whether this external target exists is unknown here.'}
        </p>
      )}
    </>
  );
}

function resolvePeer(
  snapshot: CatalogSnapshot,
  catalogs: readonly CatalogSummary[] | undefined,
  ontology: CrossStackOntology | undefined,
  peerAlias: string,
) {
  const peerImport = snapshot.catalog.imports?.[peerAlias];
  const verified = peerImport && ontology?.imports.find((entry) =>
    entry.fromCatalogId === snapshot.id &&
    entry.peerAlias === peerAlias &&
    entry.audience === peerImport.audience &&
    entry.lockSha256 === peerImport.lockSha256 &&
    entry.resolved && entry.catalogSha256,
  );
  const target = catalogs?.find((entry) => entry.id === verified?.toCatalogId);
  const peerCatalog = verified?.catalogSha256 && ontology?.catalogs.some((entry) =>
    entry.id === verified.toCatalogId && entry.catalogId === peerImport?.id && entry.audience === peerImport?.audience,
  ) ? {
    id: verified.toCatalogId,
    title: target?.title ?? peerAlias,
    catalogSha256: verified.catalogSha256,
  } : undefined;
  return { peerImport, peerCatalog };
}

type PeerNavigation = (catalogId: string, datasetId: string, tab?: 'Overview' | 'Connections', digest?: string) => void;

function Recipe({
  recipe,
  snapshot,
  version,
  dataset,
  catalogs,
  crossOntology,
  onNavigateCatalog,
  active = true,
}: {
  active?: boolean;
  recipe: CatalogRecipe;
  snapshot: CatalogSnapshot;
  version?: CatalogVersion;
  dataset: CatalogDataset;
  catalogs?: readonly CatalogSummary[];
  crossOntology?: CrossStackOntology;
  onNavigateCatalog?: PeerNavigation;
}) {
  const [parameters, setParameters] = useState<Record<string, string>>({});
  const [releaseId, setRelease] = useState('');
  const [bindingMode, setBindingMode] = useState<'release' | 'versions'>('release');
  const [versionsByInput, setVersionsByInput] = useState<Record<string, string>>({});
  const [representationsByInput, setRepresentationsByInput] = useState<Record<string, string>>({});
  const [result, setResult] = useState<QueryResult>();
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [errorDiagnostic, setErrorDiagnostic] = useState('');
  const parameterId = useId();
  const [loading, setLoading] = useState(false);
  const [sql, setSql] = useState<string>();
  const [sqlLoading, setSqlLoading] = useState(false);
  const [sqlError, setSqlError] = useState('');
  const controller = useRef<AbortController>(null);
  const sqlController = useRef<AbortController>(null);
  const queryRef = useRef<QueryRequest>(null);
  const querySupported =
    snapshot.capabilities.query &&
    (!snapshot.capabilities.queryRecipeIds ||
      snapshot.capabilities.queryRecipeIds.includes(recipe.id));
  const schema = objectOf(recipe.parameters.properties);
  const order = recipe.parameterOrder ?? Object.keys(schema);
  const required = Array.isArray(recipe.parameters.required)
    ? (recipe.parameters.required as string[])
    : [];
  const releases = snapshot.catalog.releases.filter(
    (r) => !version || r.members.includes(version.id),
  );
  useEffect(
    () => () => {
      controller.current?.abort();
      sqlController.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!active) {
      if (loading) {
        controller.current?.abort();
        setLoading(false);
        setError(
          'The viewer stopped waiting when you left this view. The native outcome may be unknown. Run it again to retry.',
        );
      }
      if (sqlLoading) {
        sqlController.current?.abort();
        setSqlLoading(false);
        setSqlError('SQL loading was cancelled. Close and reopen View SQL to retry.');
      }
    }
  }, [active, loading, sqlLoading]);
  const bindings: Record<string, ExactBinding> = {};
  const representationChoices: {
    input: string;
    choices: CatalogSnapshot['catalog']['representations'];
  }[] = [];
  const relationships = snapshot.catalog.relationships.filter((r) =>
    recipe.relationships.includes(r.id),
  );
  const requiresRelease = relationships.some((r) => r.scope === 'same_release');
  const unsupportedRelationship = relationships.some(
    (r) =>
      r.scope === 'declared' || r.scope === 'external' || !!r.target.external || !!r.target.catalog,
  );
  let bindingProblem = '';
  const release = snapshot.catalog.releases.find((r) => r.id === releaseId);
  if (unsupportedRelationship)
    bindingProblem = 'This portal cannot resolve a required relationship for this query.';
  else if (bindingMode === 'release' && !release)
    bindingProblem = 'Choose a named release for the datasets used.';
  else if (bindingMode === 'release' && release?.membership !== 'complete')
    bindingProblem = 'This release does not list all required data versions.';
  else
    for (const [input, spec] of Object.entries(recipe.inputs)) {
      if (typeof spec !== 'string') {
        bindingProblem = `Input ${input} binds peer catalog ${spec.catalog} (${spec.dataset}) and cannot execute inside a single-catalog view.`;
        break;
      }
      const alias = spec;
      const dataset = snapshot.catalog.datasets.find((d) => d.alias === alias || d.id === alias);
      const versions = snapshot.catalog.versions.filter(
        (v) =>
          v.dataset === alias &&
          (bindingMode === 'release'
            ? release?.members.includes(v.id)
            : v.id === versionsByInput[input]),
      );
      const representations = snapshot.catalog.representations.filter(
        (r) =>
          r.version === versions[0]?.id &&
          r.availability === 'available' &&
          isRecordResource(snapshot, r),
      );
      if (!dataset || versions.length !== 1 || !representations.length) {
        bindingProblem = `Input ${input} needs one data version and an available file, table or service in the selected group.`;
        break;
      }
      representationChoices.push({ input, choices: representations });
      const representation =
        representations.length === 1
          ? representations[0]
          : representations.find((r) => r.id === representationsByInput[input]);
      if (!representation) {
        bindingProblem = `Choose a file, table or service for ${input}.`;
        continue;
      }
      bindings[input] = {
        datasetId: dataset.id,
        versionId: versions[0].id,
        representationId: representation.id,
        ...(bindingMode === 'release' ? { releaseId } : {}),
      };
    }
  async function run(e: React.SyntheticEvent<HTMLFormElement>) {
    e.preventDefault();
    setError('');
    setErrorCode('');
    setResult(undefined);
    if (bindingProblem) {
      setError(bindingProblem);
      return;
    }
    const values: Record<string, ExactValue> = {};
    try {
      for (const name of order) {
        if (parameters[name] === undefined && !required.includes(name)) continue;
        values[name] = jsonInput(
          parameters[name] ?? '',
          String(objectOf(schema[name]).type ?? 'string'),
        );
      }
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setLoading(true);
    const body: QueryRequest = {
      catalogId: snapshot.id,
      catalogSha256: snapshot.identity.catalogSha256,
      recipeId: recipe.id,
      bindings,
      parameters: values,
      ...(bindingMode === 'release' ? { releaseId } : {}),
      limit: 25,
    };
    queryRef.current = body;
    try {
      const value = await request<QueryResult>('/api/query', abort.signal, body);
      if (!abort.signal.aborted) {
        if (!queryResultMatches(snapshot, body, value))
          throw new Error(
            'The response does not match this query and its selected inputs. Run the query again to retry.',
          );
        setResult(value);
      }
    } catch (e) {
      if (!abort.signal.aborted) {
        setError((e as Error).message);
        setErrorCode((e as Error & { code?: string }).code || '');
        setErrorDiagnostic(
          (e as Error & { technicalMessage?: string }).technicalMessage || (e as Error).message,
        );
      }
    } finally {
      if (!abort.signal.aborted) setLoading(false);
    }
  }
  async function showSql() {
    if (sql !== undefined) return;
    sqlController.current?.abort();
    const abort = new AbortController();
    sqlController.current = abort;
    setSqlLoading(true);
    setSqlError('');
    try {
      const response = await fetch(
        `/api/companion?${new URLSearchParams({ catalogId: snapshot.id, catalogSha256: snapshot.identity.catalogSha256, path: recipe.sql })}`,
        { signal: abort.signal, cache: 'no-store' },
      );
      if (!response.ok)
        throw new Error('The SQL file could not be loaded. Close and reopen View SQL to retry.');
      const bytes = await readText(response, 1024 * 1024);
      if (!abort.signal.aborted) setSql(bytes);
    } catch (e) {
      if (!abort.signal.aborted) setSqlError((e as Error).message);
    } finally {
      if (!abort.signal.aborted) setSqlLoading(false);
    }
  }
  return (
    <article className="recipe" data-recipe-id={recipe.id}>
      <h3>{recipe.title || 'Query title not supplied'}</h3>
      {recipe.notes?.map((n, i) => (
        <p key={i}>{n}</p>
      ))}
      <Facts
        items={[
          [
            'Each result represents',
            recipe.resultGrain ||
              snapshot.catalog.datasets.find(
                (item) => item.alias === recipe.resultDataset || item.id === recipe.resultDataset,
              )?.rowMeaning ||
              'The publisher has not supplied what each result represents.',
          ],
          [
            'Datasets used',
            Object.entries(recipe.inputs).map(([name, spec]) => {
              if (typeof spec !== 'string') {
                const { peerImport, peerCatalog } = resolvePeer(snapshot, catalogs, crossOntology, spec.catalog);
                return (
                  <span className="subline" key={name}>
                    <code>{name}</code> →{' '}
                    <Badge status="unknown">
                      Peer catalog: {spec.catalog}
                      {peerImport ? ` · ${peerImport.audience}` : ''}
                    </Badge>{' '}
                    {peerCatalog ? (
                      <a
                        href={`/workbench?catalog=${encodeURIComponent(peerCatalog.id)}&dataset=${encodeURIComponent(spec.dataset)}&tab=Overview&snapshot=${encodeURIComponent(peerCatalog.catalogSha256)}`}
                        onClick={(e) => {
                          if (onNavigateCatalog) {
                            e.preventDefault();
                            onNavigateCatalog(peerCatalog.id, spec.dataset, 'Overview', peerCatalog.catalogSha256);
                          }
                        }}
                      >
                        {peerCatalog.title} · {spec.dataset} ↗
                      </a>
                    ) : (
                      <code>
                        {spec.catalog}:{spec.dataset}
                      </code>
                    )}
                  </span>
                );
              }
              const alias = spec;
              return (
                <span className="subline" key={name}>
                  <code>{name}</code> →{' '}
                  {titleOf(
                    snapshot.catalog.datasets.find((d) => d.alias === alias || d.id === alias) ??
                      ({ id: alias, alias } as CatalogDataset),
                  )}{' '}
                  <code>{alias}</code>
                </span>
              );
            }),
          ],
          [
            'Related matching rules',
            recipe.contextualRelationships?.length
              ? recipe.contextualRelationships.map(shortId).join(', ')
              : 'None declared',
          ],
        ]}
      />
      <Cautions snapshot={snapshot} recipe={recipe} />
      <p className="muted">
        Related matching rules provide context; they do not add datasets to this query.
      </p>
      {querySupported ? (
        <form onSubmit={run} className="recipe-form">
          <p>
            A release is a named group of data versions. Choose the release or individual versions
            to use; the portal keeps these choices explicit.
          </p>
          {requiresRelease && <p>This query requires all inputs to come from the same release.</p>}
          {!requiresRelease && (
            <label className="stack-label">
              Data versions to use
              <select
                value={bindingMode}
                onChange={(e) => {
                  controller.current?.abort();
                  setLoading(false);
                  setResult(undefined);
                  setBindingMode(e.target.value as 'release' | 'versions');
                }}
              >
                <option value="release">One named release</option>
                <option value="versions">Choose versions individually</option>
              </select>
            </label>
          )}
          {bindingMode === 'release' ? (
            <label className="stack-label">
              Named release
              <select
                value={releaseId}
                onChange={(e) => {
                  controller.current?.abort();
                  setLoading(false);
                  setRelease(e.target.value);
                  setRepresentationsByInput({});
                  setResult(undefined);
                }}
              >
                <option value="">Choose a release</option>
                {releases.map((r) => (
                  <option value={r.id} key={r.id}>
                    {shortId(r.id)} · {enumLabel(r.membership)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            Object.entries(recipe.inputs)
              .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
              .map(([input, alias]) => (
                <label className="stack-label" key={input}>
                  Version for {input}
                  <select
                    value={versionsByInput[input] ?? ''}
                    onChange={(e) => {
                      controller.current?.abort();
                      setLoading(false);
                      setResult(undefined);
                      setVersionsByInput((previous) => ({ ...previous, [input]: e.target.value }));
                      setRepresentationsByInput((previous) => ({ ...previous, [input]: '' }));
                    }}
                  >
                    <option value="">Choose a data version</option>
                    {snapshot.catalog.versions
                      .filter((v) => v.dataset === alias)
                      .map((v) => (
                        <option value={v.id} key={v.id}>
                          {shortId(v.id)} · {enumLabel(v.retention)}
                        </option>
                      ))}
                  </select>
                </label>
              ))
          )}
          {representationChoices
            .filter((item) => item.choices.length > 1)
            .map(({ input, choices }) => (
              <label className="stack-label" key={input}>
                File, table or service for {input}
                <select
                  value={representationsByInput[input] ?? ''}
                  onChange={(e) => {
                    controller.current?.abort();
                    setLoading(false);
                    setResult(undefined);
                    setRepresentationsByInput((previous) => ({
                      ...previous,
                      [input]: e.target.value,
                    }));
                  }}
                >
                  <option value="">Choose a file, table or service</option>
                  {choices.map((choice) => (
                    <option key={choice.id} value={choice.id}>
                      {shortId(choice.id)} · {formatLabel(choice.mediaType, choice.kind)}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          {order.map((name) => {
            const prop = objectOf(schema[name]);
            return (
              <div className="stack-label" key={name}>
                <label htmlFor={`${parameterId}-${name}`}>
                  {String(prop.title || words(name))}
                  {required.includes(name) ? ' (required)' : ''}
                </label>
                <input
                  id={`${parameterId}-${name}`}
                  aria-describedby={`${parameterId}-${name}-help`}
                  required={required.includes(name)}
                  value={parameters[name] ?? ''}
                  onChange={(e) => {
                    controller.current?.abort();
                    setLoading(false);
                    setParameters((p) => ({ ...p, [name]: e.target.value }));
                    setResult(undefined);
                  }}
                />
                <small id={`${parameterId}-${name}-help`}>
                  {String(prop.description || `Required format: ${prop.type || 'text'}`)}
                  {Array.isArray(prop.examples) && prop.examples.length
                    ? ` Example: ${String(prop.examples[0])}.`
                    : ''}
                </small>
                <details>
                  <summary>Technical parameter details</summary>
                  <code>{name}</code>
                  <span> · Type: {String(prop.type || 'string')}</span>
                </details>
              </div>
            );
          })}
          {bindingProblem && <p className="muted">{bindingProblem}</p>}
          <button className="button primary" disabled={loading || !!bindingProblem} type="submit">
            {loading ? 'Running query…' : 'Run query'}
            <span aria-hidden="true"> →</span>
          </button>
          <span className="muted">
            Up to 25 result rows ·{' '}
            {snapshot.mode === 'fixture' ? 'synthetic example data' : 'connected data source'}
          </span>
          {loading && (
            <button
              type="button"
              onClick={() => {
                controller.current?.abort();
                setLoading(false);
                setError(
                  'Stopped waiting. The source may still finish the request; this portal does not know its outcome. Parameters remain available.',
                );
              }}
            >
              Stop waiting
            </button>
          )}
        </form>
      ) : (
        <Notice title="Example query — cannot run here">
          You can inspect the SQL and its required data. This query is not connected to an execution
          service here.
          <Raw
            value={{ recipeId: recipe.id, capabilities: snapshot.capabilities }}
            label="Query connection details"
          />
        </Notice>
      )}
      <details
        className="sql-preview"
        onToggle={(e) => {
          if (e.currentTarget.open) void showSql();
        }}
      >
        <summary>View SQL</summary>
        <p>Structured Query Language (SQL) describes how this query uses the data.</p>
        <p>
          SQL engine: <code>{recipe.dialect}</code>
        </p>
        {sqlLoading ? (
          <p role="status">Loading SQL…</p>
        ) : (
          <pre>{sql ?? 'Close and reopen to retry loading the SQL file.'}</pre>
        )}
        {sqlError && (
          <Notice
            title="SQL could not be loaded"
            kind="error"
            action={<button onClick={() => void showSql()}>Retry loading SQL</button>}
          >
            {sqlError}
          </Notice>
        )}
      </details>
      <Raw value={recipe} label="Technical query details" />
      {error && (
        <Notice
          title={
            errorCode === 'export_too_large'
              ? 'Query result could not be downloaded'
              : 'Query needs attention'
          }
          kind="error"
        >
          {error}
          {errorCode && (
            <Raw
              value={{ code: errorCode, message: errorDiagnostic || error }}
              label="Error details"
            />
          )}
        </Notice>
      )}
      <div role="status" aria-live="polite">
        {result?.status === 'ok'
          ? `${result.returned} ${result.returned === 1 ? 'query result' : 'query results'}`
          : ''}
      </div>
      {result && result.status !== 'ok' && (
        <Notice
          title={
            result.status === 'unknown'
              ? 'Query request outcome is unknown'
              : 'Query results were not loaded'
          }
        >
          {result.status === 'unknown'
            ? 'This request did not establish an outcome. The source may still finish; this portal does not know its result.'
            : result.reason}
          <Raw
            value={{ status: result.status, reason: result.reason }}
            label="Query outcome details"
          />
        </Notice>
      )}
      {result?.attempt && (
        <EvidenceRecord
          snapshot={snapshot}
          record={result.attempt}
          label="Inspect viewer query request"
        />
      )}
      {result?.status === 'ok' && (
        <>
          {queryRef.current && (
            <ResultContext
              kind="query"
              snapshot={snapshot}
              dataset={dataset}
              recipe={recipe}
              request={queryRef.current}
              result={result}
            />
          )}
          <div className="result-bar">
            <Badge status="unknown">
              {result.execution?.kind === 'fixture'
                ? 'Demonstration execution'
                : 'Connected source execution'}
            </Badge>
            {result.execution?.engine && (
              <span className="muted">
                Engine: <code>{result.execution.engine.id}</code> {result.execution.engine.version}
                {result.execution.engine.binarySha256
                  ? ` (${result.execution.engine.binarySha256.slice(0, 12)}…)`
                  : ''}
                {result.execution.elapsedMs !== undefined
                  ? ` · ${result.execution.elapsedMs} ms`
                  : ''}
              </span>
            )}
            <button
              onClick={() => {
                try {
                  if (!queryRef.current) throw new Error('Run the query again before downloading.');
                  downloadJson(
                    'ddk-query-result.json',
                    queryExport(snapshot, queryRef.current, result),
                  );
                } catch (e) {
                  setError((e as Error).message);
                  setErrorCode('export_too_large');
                  setErrorDiagnostic((e as Error).message);
                }
              }}
            >
              Download query and results (JSON) ↓
            </button>
          </div>
          <p className="muted">
            Download includes the query request, its data version choices, and up to 25 returned
            rows with all fields and exact numbers. JSON is a structured data-file format.
          </p>
          <BlankValuesHelp />
          {result.rows.length ? (
            <ResultTable
              rows={result.rows}
              columns={result.columns}
              caption={
                queryRef.current
                  ? resultCaption({
                      kind: 'query',
                      snapshot,
                      dataset,
                      recipe,
                      request: queryRef.current,
                      result,
                    })
                  : undefined
              }
            />
          ) : (
            <Notice title="No matching results">
              This query completed with no matches for the selected data versions and parameters.
            </Notice>
          )}
          <Raw value={result.execution} label="Technical execution record" />
          {result.execution?.kind === 'owner' && result.execution.record && (
            <EvidenceRecord
              snapshot={snapshot}
              record={result.execution.record}
              active={active}
              label="Inspect native query receipt"
            />
          )}
        </>
      )}
    </article>
  );
}
export function Connections({
  snapshot,
  dataset,
  version,
  onNavigate,
  catalogs,
  onNavigateCatalog,
  releaseId,
  focusedRecipeId,
  active = true,
}: {
  snapshot: CatalogSnapshot;
  dataset: CatalogDataset;
  version?: CatalogVersion;
  onNavigate: (id: string, versionId?: string, releaseId?: string) => void;
  catalogs?: readonly CatalogSummary[];
  onNavigateCatalog?: PeerNavigation;
  releaseId?: string;
  focusedRecipeId?: string;
  active?: boolean;
}) {
  useEffect(() => {
    if (active && focusedRecipeId)
      document
        .querySelector(
          `[role=tabpanel]:not([hidden]) [data-recipe-id="${CSS.escape(focusedRecipeId)}"]`,
        )
        ?.scrollIntoView({ block: 'start' });
  }, [focusedRecipeId, active]);
  const snapIdx = getSnapshotIndex(snapshot);
  const relationships = snapIdx.relationshipsForDataset(dataset);
  const concepts = snapIdx.conceptsForDataset(dataset);
  const recipes = snapIdx.recipesForDataset(dataset);
  const assembly = objectOf(snapshot.catalog.extensions?.['urn:ddk:catalog:assembly']);
  const assessmentScope = objectOf(assembly.relationshipAssessmentScope);
  const conceptUris = [...new Set(concepts.map((c) => c.concept.trim()).filter(Boolean))].sort();
  const conceptUrisKey = conceptUris.join('\0');
  const hasImports = Object.keys(snapshot.catalog.imports ?? {}).length > 0;
  const [crossOntology, setCrossOntology] = useState<CrossStackOntology>();
  useEffect(() => {
    setCrossOntology(undefined);
    if (!active || (!conceptUris.length && !hasImports)) return;
    const abort = new AbortController();
    let url = '/api/ontology';
    if (conceptUris.length === 0) {
      url = '/api/ontology?view=index';
    } else if (conceptUris.length <= 64) {
      const params = new URLSearchParams();
      for (const uri of conceptUris) params.append('concepts', uri);
      url = `/api/ontology?${params}`;
    }
    request<CrossStackOntology>(url, abort.signal)
      .then((res) => {
        if (!abort.signal.aborted) setCrossOntology(res);
      })
      .catch(() => {
        // Best-effort cross-stack enrichment; local concept card still renders cleanly.
      });
    return () => abort.abort();
  }, [snapshot.id, snapshot.identity.catalogSha256, conceptUrisKey, hasImports, active]);
  return (
    <>
      <Section
        title="Related data"
        aside={<span className="muted">{relationships.length} declared</span>}
      >
        <p>
          These links describe how fields can connect datasets. Their declarations and matching-rule
          assessments do not establish which records match.
        </p>
        {Object.hasOwn(assembly, 'relationshipAssessmentScope') && (
          <Notice title="Matching rule assessment: Unknown">
            {assessmentScope.status === 'unknown' &&
            typeof assessmentScope.reason === 'string' &&
            assessmentScope.reason.trim()
              ? assessmentScope.reason
              : 'The catalog does not supply a usable assessment scope.'}
          </Notice>
        )}
        {relationships.length ? (
          relationships.map((r) => {
            const outgoing = r.source.dataset === dataset.alias || r.source.dataset === dataset.id;
            const peerAlias = outgoing && !r.target.external ? r.target.catalog : undefined;
            const peerInfo = peerAlias ? resolvePeer(snapshot, catalogs, crossOntology, peerAlias) : undefined;
            const otherAlias = outgoing ? r.target.dataset : r.source.dataset;
            const target = peerAlias ? undefined : snapIdx.datasetByRef(otherAlias);
            const release = releaseId ? snapIdx.releasesById.get(releaseId) : undefined;
            const releaseMemberSet = release ? new Set(release.members) : undefined;
            const targetVersions =
              target && releaseMemberSet
                ? snapIdx.versionsForDataset(target).filter((v) => releaseMemberSet.has(v.id))
                : [];
            const boundTarget =
              r.scope === 'same_release' &&
              release?.membership === 'complete' &&
              targetVersions.length === 1
                ? targetVersions[0]
                : undefined;
            return (
              <article className="relationship" key={r.id} data-relationship-id={r.id}>
                <div className="relationship-route">
                  <span>{titleOf(dataset)}</span>
                  <span aria-hidden="true">{outgoing ? '→' : '←'}</span>
                  {peerAlias ? (
                    <>
                      <Badge status="unknown">
                        Peer catalog: {peerAlias}
                        {peerInfo?.peerImport ? ` · ${peerInfo.peerImport.audience}` : ''}
                      </Badge>
                      {peerInfo?.peerCatalog && r.target.dataset ? (
                        <a
                          className="peer-catalog-jump"
                          href={`/workbench?catalog=${encodeURIComponent(peerInfo.peerCatalog.id)}&dataset=${encodeURIComponent(r.target.dataset)}&tab=Overview&snapshot=${encodeURIComponent(peerInfo.peerCatalog.catalogSha256)}`}
                          onClick={(e) => {
                            if (onNavigateCatalog) {
                              e.preventDefault();
                              onNavigateCatalog(peerInfo.peerCatalog!.id, r.target.dataset!, 'Overview', peerInfo.peerCatalog!.catalogSha256);
                            }
                          }}
                        >
                          Open in {peerInfo.peerCatalog.title} · {r.target.dataset} ↗
                        </a>
                      ) : (
                        <code>
                          {peerAlias}:{r.target.dataset}
                        </code>
                      )}
                    </>
                  ) : target ? (
                    <button
                      onClick={() =>
                        onNavigate(target.id, boundTarget?.id, boundTarget ? releaseId : undefined)
                      }
                    >
                      {titleOf(target)} ·{' '}
                      {boundTarget ? 'version in the same release' : 'dataset description'} ↗
                    </button>
                  ) : r.target.external && safeLink(r.target.external) ? (
                    <a href={safeLink(r.target.external)} target="_blank" rel="noreferrer">
                      Open external source · {new URL(r.target.external).hostname}
                    </a>
                  ) : (
                    <code>{r.target.external || r.target.dataset}</code>
                  )}
                </div>
                {peerAlias && peerInfo?.peerImport && !peerInfo.peerCatalog && (
                  <p className="muted">
                    Declared peer catalog <code>{peerInfo.peerImport.id}</code> is not registered in
                    this portal instance.
                  </p>
                )}
                <p>{r.meaning}</p>
                <p className="muted">
                  Declared requirement:{' '}
                  {r.resolution === 'required'
                    ? 'Matching records required'
                    : r.resolution === 'unresolved_allowed'
                      ? 'Unmatched records allowed'
                      : r.resolution === 'external'
                        ? 'External reference'
                        : 'Unknown'}
                </p>
                {r.unresolvedReason && (
                  <p className="muted">
                    Unresolved key reason: {enumLabel(r.unresolvedReason)} (
                    <code>{r.unresolvedReason}</code>)
                  </p>
                )}
                {r.target.external &&
                  (r.target.externalDataset ||
                    r.target.externalKeyFields?.length ||
                    r.target.limitations) && (
                    <div className="relationship-external-details muted">
                      {r.target.externalDataset && (
                        <p>
                          External dataset: <code>{r.target.externalDataset}</code>
                        </p>
                      )}
                      {r.target.externalKeyFields && r.target.externalKeyFields.length > 0 && (
                        <p>
                          External key fields:{' '}
                          {r.target.externalKeyFields.map((field, idx) => (
                            <span key={field}>
                              {idx > 0 ? ', ' : ''}
                              <code>{field}</code>
                            </span>
                          ))}
                        </p>
                      )}
                      {r.target.limitations && <p>External limitations: {r.target.limitations}</p>}
                    </div>
                  )}
                {r.joinMetrics && (
                  <div className="relationship-join-metrics">
                    <p>
                      <strong>Observed join metrics:</strong>{' '}
                      {r.joinMetrics.floorPct !== undefined && (
                        <>Match floor {textValue(r.joinMetrics.floorPct)}% · </>
                      )}
                      {r.joinMetrics.matchedRows !== undefined && (
                        <>
                          {r.joinMetrics.matchedRows.toLocaleString('en-US')} matched
                          {r.joinMetrics.totalSourceRows !== undefined
                            ? ` of ${r.joinMetrics.totalSourceRows.toLocaleString('en-US')} source rows`
                            : ''}{' '}
                          ·{' '}
                        </>
                      )}
                      <span className="muted">Basis: {r.joinMetrics.basis}</span>
                    </p>
                    <details>
                      <summary>Join metrics evidence</summary>
                      <RecordLink record={r.joinMetrics.record} />
                      <EvidenceRecord
                        snapshot={snapshot}
                        record={r.joinMetrics.record}
                        label="Inspect join metrics record"
                      />
                    </details>
                  </div>
                )}
                {!boundTarget && target && (
                  <p className="muted">
                    Opens the dataset description. This link does not open matching records.
                  </p>
                )}
                <details>
                  <summary>Matching rules</summary>
                  <Facts
                    items={[
                      [
                        'Source keys',
                        r.source.paths.map((p, i) => (
                          <code className="subline" key={i}>
                            {pathLabel(p)}
                          </code>
                        )),
                      ],
                      ...(r.source.when
                        ? ([
                            [
                              'Source condition',
                              <code>
                                {('all' in r.source.when ? r.source.when.all : [r.source.when])
                                  .map((c) => `${c.field} = ${textValue(c.equals)}`)
                                  .join(' AND ')}
                              </code>,
                            ],
                          ] as [string, React.ReactNode][])
                        : []),
                      [
                        'Target keys',
                        r.target.paths?.map((p, i) => (
                          <code className="subline" key={i}>
                            {pathLabel(p)}
                          </code>
                        )) || 'External target',
                      ],
                      ...(r.target.when
                        ? ([
                            [
                              'Target condition',
                              <code>
                                {('all' in r.target.when ? r.target.when.all : [r.target.when])
                                  .map((c) => `${c.field} = ${textValue(c.equals)}`)
                                  .join(' AND ')}
                              </code>,
                            ],
                          ] as [string, React.ReactNode][])
                        : []),
                      ...(r.when
                        ? ([
                            [
                              'Condition',
                              <code>
                                {('all' in r.when ? r.when.all : [r.when])
                                  .map((c) => `${c.field} = ${textValue(c.equals)}`)
                                  .join(' AND ')}
                              </code>,
                            ],
                          ] as [string, React.ReactNode][])
                        : []),
                      [
                        'Match & cardinality',
                        `${enumLabel(r.match)} · ${enumLabel(r.cardinality)}`,
                      ],
                      ['Scope & nulls', `${enumLabel(r.scope)} · nulls: ${enumLabel(r.nulls)}`],
                    ]}
                  />
                  {r.scopeDescription && <p>{r.scopeDescription}</p>}
                </details>
                <RelationshipAssessment
                  snapshot={snapshot}
                  relationshipId={r.id}
                  external={!!r.target.external}
                />
                <Raw value={r} label="Technical relationship details" />
              </article>
            );
          })
        ) : (
          <Notice title="No related datasets are listed">
            A matching field name alone does not establish a connection.
          </Notice>
        )}
      </Section>
      {concepts.length > 0 && (
        <Section
          title="Shared concepts"
          aside={<span className="muted">{concepts.length} declared</span>}
        >
          <p>
            Shared semantic concepts identify fields that represent the same identifier or attribute
            across datasets or imported catalogs.
          </p>
          {concepts.map((concept) => {
            const matches = [...(concept.exactMatch ?? []), ...(concept.closeMatch ?? [])];
            const peerOccurrences = crossOntology
              ? otherStackOccurrencesForConcept(crossOntology, concept.concept, snapshot.id)
              : [];
            return (
              <article className="relationship concept-card" key={concept.concept}>
                <div className="relationship-route">
                  <code>{concept.concept}</code>
                  {concept.conceptKind && (
                    <Badge status="unknown">{enumLabel(concept.conceptKind)}</Badge>
                  )}
                </div>
                {concept.description && <p>{concept.description}</p>}
                {concept.iriTemplate && (
                  <p className="muted">
                    IRI template: <code>{concept.iriTemplate}</code>
                  </p>
                )}
                {concept.exactMatch && concept.exactMatch.length > 0 && (
                  <p className="muted">
                    Exact match:{' '}
                    {concept.exactMatch.map((uri, idx) => (
                      <span key={uri}>
                        {idx > 0 ? ', ' : ''}
                        {safeLink(uri) ? (
                          <a href={safeLink(uri)} target="_blank" rel="noreferrer">
                            {uri}
                          </a>
                        ) : (
                          <code>{uri}</code>
                        )}
                      </span>
                    ))}
                  </p>
                )}
                {matches.length > (concept.exactMatch?.length ?? 0) && concept.closeMatch && (
                  <p className="muted">
                    Close match:{' '}
                    {concept.closeMatch.map((uri, idx) => (
                      <span key={uri}>
                        {idx > 0 ? ', ' : ''}
                        {safeLink(uri) ? (
                          <a href={safeLink(uri)} target="_blank" rel="noreferrer">
                            {uri}
                          </a>
                        ) : (
                          <code>{uri}</code>
                        )}
                      </span>
                    ))}
                  </p>
                )}
                <ul>
                  {concept.fields.map((field, idx) => {
                    if (field.catalog) {
                      const { peerImport, peerCatalog } = resolvePeer(
                        snapshot,
                        catalogs,
                        crossOntology,
                        field.catalog,
                      );
                      return (
                        <li key={`${field.catalog}:${field.dataset}:${idx}`}>
                          <Badge status="unknown">
                            Peer catalog: {field.catalog}
                            {peerImport ? ` · ${peerImport.audience}` : ''}
                          </Badge>{' '}
                          {peerCatalog ? (
                            <a
                              className="peer-catalog-jump"
                              href={`/workbench?catalog=${encodeURIComponent(peerCatalog.id)}&dataset=${encodeURIComponent(field.dataset)}&tab=Overview&snapshot=${encodeURIComponent(peerCatalog.catalogSha256)}`}
                              onClick={(e) => {
                                if (onNavigateCatalog) {
                                  e.preventDefault();
                                  onNavigateCatalog(peerCatalog.id, field.dataset, 'Overview', peerCatalog.catalogSha256);
                                }
                              }}
                            >
                              {peerCatalog.title} · {field.dataset} ↗
                            </a>
                          ) : (
                            <code>
                              {field.catalog}:{field.dataset}
                            </code>
                          )}{' '}
                          · <code>{pathLabel(field.path)}</code>
                        </li>
                      );
                    }
                    const linkedDataset = snapshot.catalog.datasets.find(
                      (d) => d.alias === field.dataset || d.id === field.dataset,
                    );
                    const isCurrent =
                      linkedDataset?.id === dataset.id || field.dataset === dataset.alias;
                    return (
                      <li key={`local:${field.dataset}:${idx}`}>
                        {linkedDataset && !isCurrent ? (
                          <button type="button" onClick={() => onNavigate(linkedDataset.id)}>
                            {titleOf(linkedDataset)} ↗
                          </button>
                        ) : (
                          <span>{linkedDataset ? titleOf(linkedDataset) : field.dataset}</span>
                        )}{' '}
                        · <code>{pathLabel(field.path)}</code>
                      </li>
                    );
                  })}
                </ul>
                {peerOccurrences.length > 0 && (
                  <div className="peer-concept-links" style={{ marginTop: '0.5rem' }}>
                    <p className="muted" style={{ marginBottom: '0.25rem' }}>
                      <strong>Also appears in other stacks</strong>
                    </p>
                    <ul>
                      {peerOccurrences.map((occ, occIdx) => (
                        <li key={`other:${occ.catalogId}:${occ.dataset}:${occ.fieldPath}:${occIdx}`}>
                          <Badge status={occ.resolved ? 'available' : 'unknown'}>
                            {occ.catalogTitle}
                          </Badge>{' '}
                          {occ.resolved && occ.catalogSha256 ? (
                            <a
                              className="peer-catalog-jump"
                              href={`/workbench?catalog=${encodeURIComponent(occ.catalogId)}&dataset=${encodeURIComponent(occ.datasetId ?? occ.dataset)}&tab=Connections${occ.catalogSha256 ? `&snapshot=${encodeURIComponent(occ.catalogSha256)}` : ''}`}
                              onClick={(e) => {
                                if (onNavigateCatalog) {
                                  e.preventDefault();
                                  onNavigateCatalog(
                                    occ.catalogId,
                                    occ.datasetId ?? occ.dataset,
                                    'Connections',
                                    occ.catalogSha256,
                                  );
                                }
                              }}
                            >
                              {occ.datasetTitle ?? occ.dataset} ↗
                            </a>
                          ) : (
                            <code>{occ.dataset}</code>
                          )}{' '}
                          · <code>{occ.fieldPath}</code>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </article>
            );
          })}
        </Section>
      )}
      <Section
        title="Questions and queries"
        aside={
          <span className="muted">
            {recipes.length} documented {recipes.length === 1 ? 'query' : 'queries'} ·{' '}
            {
              recipes.filter(
                (r) =>
                  snapshot.capabilities.query &&
                  (!snapshot.capabilities.queryRecipeIds ||
                    snapshot.capabilities.queryRecipeIds.includes(r.id)),
              ).length
            }{' '}
            runnable here
          </span>
        }
      >
        {focusedRecipeId && !recipes.some((recipe) => recipe.id === focusedRecipeId) && (
          <Notice title="The linked query is not listed for this dataset">
            Choose one of the documented queries below or return to its guide.
          </Notice>
        )}
        {recipes.length ? (
          recipes.map((r) => (
            <Recipe
              key={`${r.id}:${version?.id}`}
              recipe={r}
              active={active}
              snapshot={snapshot}
              version={version}
              dataset={dataset}
              catalogs={catalogs}
              crossOntology={crossOntology}
              onNavigateCatalog={onNavigateCatalog}
            />
          ))
        ) : (
          <Notice title="No queries are listed">
            The publisher has not supplied a query for this dataset.
          </Notice>
        )}
      </Section>
      {!!publisherMetadata(snapshot).contextualRelations.length && (
        <Section title="Publisher’s upstream context">
          <p>
            These are publisher descriptions of upstream tables for this catalog. They do not
            establish local datasets, executable joins, or observed matches.
          </p>
          {publisherMetadata(snapshot).contextualRelations.map((relation) => (
            <details className="context-scope" key={relation.id}>
              <summary>
                {words(relation.table)} · {relation.family}
              </summary>
              <p>{relation.rowMeaning}</p>
              <p>{relation.limits}</p>
              <Raw value={relation} label="Exact upstream table declaration" />
            </details>
          ))}
        </Section>
      )}
    </>
  );
}
