/** The Worker that Wrangler deploys: the row search with the search engine you supply in engine.mjs. */
import { engine } from './engine.mjs';
import { rowSearchWorker } from './serve';

export default rowSearchWorker(engine);
