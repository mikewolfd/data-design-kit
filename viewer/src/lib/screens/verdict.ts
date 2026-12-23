/** What a dataset's checks add up to. A check that never ran and one with no known result stay two different facts. */
import type { CheckLine } from './dataset-view';
import { count } from './names';

export function verdictOf(checks: Pick<CheckLine, 'status'>[]): { says: string; rest?: string } {
  const n = checks.length;
  const tally = (status: CheckLine['status']) =>
    checks.filter((check) => check.status === status).length;
  const [passed, failed, unknown, notRun] = [
    tally('passed'),
    tally('failed'),
    tally('unknown'),
    tally('not_run'),
  ];
  const rest = [
    notRun && `${notRun} ${notRun === 1 ? 'wasn’t' : 'weren’t'} run`,
    unknown && `${unknown} ${unknown === 1 ? 'has' : 'have'} no known result`,
  ]
    .filter(Boolean)
    .join(' and ');
  const others = rest ? { rest } : {};
  if (failed) return { says: `${failed} of ${count(n, 'check')} failed`, ...others };
  if (passed === n) return { says: n === 1 ? 'The one check passed' : `All ${n} checks passed` };
  if (passed) return { says: `${passed} of ${count(n, 'check')} passed`, ...others };
  if (n === 1)
    return {
      says: notRun
        ? 'One check is listed, but it wasn’t run'
        : 'One check is listed, but its result isn’t known',
    };
  if (notRun === n) return { says: `${n} checks are listed, but none was run` };
  if (unknown === n) return { says: `${n} checks are listed, but no result is known` };
  return { says: `${n} checks are listed. ${rest}` };
}
