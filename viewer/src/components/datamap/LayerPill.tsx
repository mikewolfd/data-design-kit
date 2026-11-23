import { LAYER_META, type LayerId } from '../../lib/layers';

export function LayerPill({
  layer,
  compact = false,
}: {
  layer: LayerId;
  compact?: boolean;
}) {
  const meta = LAYER_META[layer];
  return (
    <span className={`layer-pill layer-${layer}`} title={`${meta.shortLabel} — ${meta.title}`}>
      <span className="layer-pill-code">{meta.code}</span>
      {!compact && <span>{meta.id.charAt(0).toUpperCase() + meta.id.slice(1)}</span>}
    </span>
  );
}
