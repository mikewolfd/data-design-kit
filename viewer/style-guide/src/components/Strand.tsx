import { Fragment } from 'react';

export type Node = { kind?: string; title: string; says?: string; href?: string; here?: boolean; stop?: boolean; tie?: string };

/** Datasets in a line, each tie naming what the two sides share. A dotted line means the trail ends. */
export function Strand({ nodes, label }: { nodes: Node[]; label: string }) {
  return (
    <ol className="strand" aria-label={label}>
      {nodes.map((node, index) => (
        <li key={`${index}-${node.title}`}>
          <Fragment>
            {node.tie && <div className={node.stop ? 'tie stop' : 'tie'}>{node.tie}</div>}
            <div className={`node${node.here ? ' here' : ''}${node.stop ? ' stop' : ''}`}>
              {node.kind && <p>{node.kind}</p>}
              {node.href ? <a href={node.href}>{node.title}</a> : <b>{node.title}</b>}
              {node.says && <p>{node.says}</p>}
            </div>
          </Fragment>
        </li>
      ))}
    </ol>
  );
}
