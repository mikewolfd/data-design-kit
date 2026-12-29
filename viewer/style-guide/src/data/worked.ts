/** The question that the drawn front page answers. A site states its own in `picks.questions` of its published list. */
import profile from '../../../../deploy/spicygov/federation.json';
import { readPicks } from '../../../src/lib/screens/picks';

export const worked = readPicks(profile.picks).questions[0]!;
