import { formatByExtension, canonicalFormat } from '../registry.mjs';

/**
 * Which stages this job will actually run. The progress total must only count
 * those — otherwise a fully native conversion caps below 100% because the
 * unused delegate weight never starts.
 */
export function plannedStages(plan, registry) {
  const inputFormats = (plan.inputs ?? []).map((i) => (i.format ? canonicalFormat(i.format) : formatByExtension(i.path)));
  const outFmt = plan.output?.format ? canonicalFormat(plan.output.format) : formatByExtension(plan.output?.path ?? '');

  const usesBackend =
    inputFormats.some((f) => {
      const slot = f ? registry.resolveParser(f) : null;
      return Boolean(slot && slot.kind === 'backend');
    }) ||
    Boolean(outFmt && (() => {
      const slot = registry.resolveRenderer(outFmt);
      return slot && slot.kind === 'backend';
    })());

  return usesBackend ? ['parse', 'delegate', 'render', 'finalize'] : ['parse', 'render', 'finalize'];
}

/**
 * Default weights for the planned stage set.
 *
 * A delegated job spends most of its wall time inside the external backend, so
 * the delegate stage gets the dominant weight; the native-render stage is then
 * a cheap serialisation step. These are defaults (G1/A1) and can be overridden
 * with `--progress-weight stage=value`.
 */
export function stageWeightsFor(planned) {
  const hasDelegate = planned.includes('delegate');
  if (hasDelegate) {
    return { parse: 0.25, delegate: 0.55, render: 0.15, finalize: 0.05 };
  }
  return { parse: 0.5, render: 0.45, finalize: 0.05 };
}
