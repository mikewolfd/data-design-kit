/** The question that the drawn front page answers. A site states its own in `picks.questions` of its published list. */
import profile from '../../../../deploy/spicygov/federation.json';
import { readPicks } from '../../../src/lib/screens/picks';

const picks = readPicks(profile.picks);
export const worked = picks.questions[0]!;
/** The row that the drawn pages offer to follow. */
export const follow = picks.follows[0]!;
