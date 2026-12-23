/** The only way in to the query server. It has no public address: the site's Worker calls it by a service binding. */
import { Container, getContainer } from '@cloudflare/containers';
import { WorkerEntrypoint } from 'cloudflare:workers';

export class QueryServer extends Container {
  defaultPort = 8080;
  /* Cloudflare charges for memory while the machine is awake, so it sleeps soon after the last question. */
  sleepAfter = '2m';
}

type Env = { QUERY_SERVER: DurableObjectNamespace<QueryServer> };

export default class extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    /* One name means one machine, whoever asks. */
    return getContainer(this.env.QUERY_SERVER, 'only').fetch(request);
  }
}
