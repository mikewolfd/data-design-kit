import type { ExactBinding, RelationshipWhenDiscriminator } from './types';

// Indices are local to this response. Never use a dataset alias or a displayed
// field value as a globally unique record identifier.
export type GraphNode = {
  catalogId: string;
  catalogSha256: string;
  catalogTitle: string;
  datasetTitle: string;
  binding: ExactBinding;
};

export type GraphEndpoint = {
  node: number;
  fields: string[];
  when?: RelationshipWhenDiscriminator;
};

export type GraphEdge = {
  id: string;
  origin?: 'catalog' | 'federation' | 'derived';
  concept?: string;
  source: GraphEndpoint;
  target: GraphEndpoint;
  nulls: string;
};

export type RecordGraph = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  incomplete: boolean;
};
