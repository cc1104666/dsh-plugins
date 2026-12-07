import { openStore } from './store.mjs';
import { createGateway } from './gateway.mjs';

const store = openStore();
const gateway = createGateway({ store });
const catalog = await gateway.discover();
const config = store.get();
if (config.pools.length === 0) {
  for (const platform of catalog.filter((entry) => entry.ok)) {
    for (const model of platform.models) {
      let pool = config.pools.find((entry) => entry.id === model);
      if (!pool) { pool = { id: model, enabled: true, members: [] }; config.pools.push(pool); }
      pool.members.push({ source: platform.source, model, enabled: true });
    }
  }
  store.save(config, store.revision());
}
console.log(JSON.stringify({ platforms: catalog.map((entry) => ({ id: entry.source, ok: entry.ok, models: entry.models.length })), pools: store.get().pools.length, shared: store.get().pools.filter((pool) => pool.members.length > 1).map((pool) => ({ id: pool.id, platforms: pool.members.map((member) => member.source) })) }, null, 2));
