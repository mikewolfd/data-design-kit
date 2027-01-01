/** Private ENAM Cloudflare Container gateway for `vpack-server` (Service Binding only). */
import { Container, getContainer, getRandom } from '@cloudflare/containers';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { createVpackContainerGateway, type VpackGatewayEnv } from './gateway';

export class VpackContainer extends Container {
  defaultPort = 8080;
  /* Scale to zero during idle periods to keep monthly Container costs bounded (~$12/mo idle profile). */
  sleepAfter = '15m';
  enableInternet = false;
  pingEndpoint = '/healthz';
  envVars = {
    VPACK_DDK_ROOT: '/data/ddk',
    VPACK_FSQ1_MODEL: '/models/champion_bge_4l_h384_256d.fsq1',
    VPACK_FSQ1_SHA256: 'd558f98bab192b01ed1ba5b134691f35a35e03682508ebc094ef79d851ae955a',
    VPACK_FSQ1_POOL_SIZE: '4',
    VPACK_MAX_CONCURRENCY: '8',
    VPACK_FRAME_CACHE_MIB: '512',
  };
}

type Env = VpackGatewayEnv & {
  VPACK_CONTAINER: DurableObjectNamespace<VpackContainer>;
  ROW_SEARCH_BUCKET?: R2Bucket;
};

export default class extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const gateway = createVpackContainerGateway({
      getContainerByName: (name) => getContainer(this.env.VPACK_CONTAINER, name),
      getRandomContainer: (poolSize) => getRandom(this.env.VPACK_CONTAINER, poolSize),
    });
    return gateway(request, this.env);
  }
}
