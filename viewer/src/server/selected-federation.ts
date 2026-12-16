import { federation, registrations } from '../../deployments/spicygov';
import { isObject, parseMetadata } from '../domain/exact';
import type { FederationEndpoint, FederationLink, FederationPin } from '../domain/types';
import type { CloudflareCatalogRegistrationConfig } from './cloudflare-platform';
import type { ObjectByteStorePort } from './ports';
import { fail, LIMITS, sha256HexWeb } from './shared';

type Member = {
  pin: FederationPin;
  prefix: string;
  catalogSha256: string;
  releaseId: string;
};
export type Selection = {
  digest: string;
  members: Map<string, Member>;
  links: FederationLink[];
};

const digest = /^[a-f0-9]{64}$/;
const base = new URL('.', federation.url);
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((field) => typeof field === 'string' && field.length > 0);

function requireValid(condition: unknown): asserts condition {
  if (!condition) fail('invalid_federation', 'The public federation failed verification.', 409);
}

// Other deployments and individually pinned registrations remain independent.
export function usesFederation(config: ReadonlyMap<string, CloudflareCatalogRegistrationConfig>) {
  return Object.entries(registrations).every(([name, spec]) => {
    const reg = config.get(name);
    return (
      reg &&
      reg.audience !== 'local' &&
      !reg.lockSha256 &&
      (!reg.catalogId || spec.id === reg.catalogId) &&
      reg.publicBaseUrl + '/' + reg.pointerKey === spec.current
    );
  });
}

export async function selectFederation(
  store: ObjectByteStorePort,
  previous?: Selection,
): Promise<Selection> {
  const signal = AbortSignal.timeout(LIMITS.deadlineMs);
  const parse = (bytes: Uint8Array) =>
    parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const pointer = parse(
    await store.getBytes(base.pathname.slice(1) + 'current.json', {
      maxBytes: LIMITS.lockBytes,
      signal,
    }),
  );
  function key(ref: any, folder: string, file: string) {
    requireValid(
      typeof ref?.sha256 === 'string' &&
        digest.test(ref.sha256) &&
        Number.isSafeInteger(ref.size) &&
        ref.size > 0 &&
        ref.size <= LIMITS.fileBytes,
    );
    const path = folder + '/' + ref.sha256 + '/' + file;
    requireValid(ref.url === base.href + path);
    return base.pathname.slice(1) + path;
  }
  async function verified(ref: any, path: string) {
    const bytes = await store.getBytes(path, { maxBytes: ref.size, signal });
    requireValid(bytes.byteLength === ref.size && (await sha256HexWeb(bytes)) === ref.sha256);
    return parse(bytes);
  }
  requireValid(
    pointer?.schema_version === 'ddk-federation-pointer-v1' &&
      pointer.id === base.href &&
      pointer.release_id === pointer.federation?.sha256,
  );
  const path = key(pointer.federation, 'releases', 'federation.json');
  if (previous && previous.digest === pointer.release_id) return previous;
  const manifest = await verified(pointer.federation, path);
  requireValid(
    manifest?.schema_version === 'ddk-federation-v1' &&
      manifest['@id'] === base.href &&
      isObject(manifest.catalogs) &&
      Object.keys(manifest.catalogs).length === Object.keys(registrations).length,
  );
  const members = new Map<string, Member>();
  for (const [registration, spec] of Object.entries(registrations)) {
    const m = manifest.catalogs[registration];
    const root = new URL('releases/', spec.current);
    requireValid(
      m?.id === spec.id &&
        m.current === spec.current &&
        typeof m.lockSha256 === 'string' &&
        digest.test(m.lockSha256) &&
        typeof m.catalogSha256 === 'string' &&
        digest.test(m.catalogSha256) &&
        typeof m.releaseId === 'string' &&
        !!m.releaseId &&
        typeof m.url === 'string' &&
        m.url.startsWith(root.href) &&
        /^[0-9a-f]{64}\/catalog\/catalog\.ddk\.json$/.test(m.url.slice(root.href.length)) &&
        m.lockUrl === new URL('catalog.lock.json', m.url).href,
    );
    members.set(registration, {
      pin: { registration, id: spec.id, lockSha256: m.lockSha256, audience: 'public' },
      prefix: new URL('.', m.url).pathname.slice(1, -1),
      catalogSha256: m.catalogSha256,
      releaseId: m.releaseId,
    });
  }
  const graph = await verified(manifest.graph, key(manifest.graph, 'objects', 'record-graph.json'));
  requireValid(
    graph?.schema_version === 'ddk-record-graph-v1' &&
      Array.isArray(graph.nodes) &&
      Array.isArray(graph.edges) &&
      graph.nodes.length <= LIMITS.files &&
      graph.edges.length <= LIMITS.files,
  );
  function endpoint(side: any): FederationEndpoint {
    requireValid(Number.isSafeInteger(side?.node) && strings(side.fields) && side.fields.length);
    const node = graph.nodes[side.node];
    const member = members.get(node?.catalogId);
    requireValid(
      member &&
        member.catalogSha256 === node.catalogSha256 &&
        member.releaseId === node.binding?.releaseId &&
        typeof node.alias === 'string' &&
        node.alias &&
        (side.select === undefined || strings(side.select)),
    );
    if (side.when !== undefined) {
      const tests = side.when?.all ?? [side.when];
      requireValid(
        Array.isArray(tests) &&
          tests.length &&
          tests.every(
            (c) =>
              typeof c?.field === 'string' &&
              !!c.field &&
              c.equals !== undefined &&
              c.equals !== null,
          ),
      );
    }
    return {
      pin: member.pin,
      dataset: node.alias,
      paths: side.fields.map((field: string) => [{ field }]),
      ...(side.select && { select: side.select }),
      ...(side.when && { when: side.when }),
    };
  }
  const links: FederationLink[] = [];
  const ids = new Set<string>();
  for (const edge of graph.edges) {
    requireValid(typeof edge?.id === 'string' && !!edge.id && !ids.has(edge.id));
    ids.add(edge.id);
    if (edge.origin === 'catalog') continue;
    requireValid(edge.origin === 'federation' && edge.nulls === 'skip');
    const source = endpoint(edge.source),
      target = endpoint(edge.target);
    requireValid(source.paths.length === target.paths.length);
    links.push({ id: edge.id, source, target });
  }
  return { digest: pointer.release_id, members, links };
}
