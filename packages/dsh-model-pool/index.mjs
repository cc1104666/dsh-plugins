import { pathToFileURL } from 'node:url';
import { openStore } from './store.mjs';
import { createGateway } from './gateway.mjs';

export const name = 'dsh-model-pool';

export function apply(ctx) {
  const store = openStore();
  let settings;
  let publication = Promise.resolve();
  const publish = () => {
    publication = publication.catch(() => {}).then(async () => {
      if (!settings) return;
      const config = store.get();
      const models = config.pools.filter((pool) => pool.enabled && pool.members.some((member) => member.enabled && config.sources.some((source) => source.id === member.source && source.enabled))).map((pool) => ({ id: pool.id, name: pool.id, input: ['text'] }));
      await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', 'model-pool'], value: { displayName: '统一模型池', apiKeyEnv: 'DSH_MODEL_POOL_API_KEY', api: 'openai-completions', baseURL: `http://127.0.0.1:${config.port}/v1`, models } }]);
    });
    return publication;
  };
  const gateway = createGateway({ store, logger: ctx.logger || console, onChange: publish });
  gateway.listen().then(() => console.log(`[model-pool] 统一出口：http://127.0.0.1:${store.get().port}/v1；管理页：http://127.0.0.1:${store.get().port}/`)).catch((error) => console.error('[model-pool] 启动失败', error.message));
  ctx.effect(() => () => gateway.close());
  ctx.inject(['settings', 'credentials'], async (scope) => {
    settings = scope.settings;
    await scope.credentials.set('DSH_MODEL_POOL_API_KEY', store.get().apiKey);
    await publish();
  });
  ctx.inject(['webServer'], (scope) => {
    scope.webServer.register({ kind: 'exact', path: '/plugins/dsh-model-pool/manager', handler: (request, response) => {
      // 管理链接仅由 DSH 已认证的插件路由提供，不暴露给统一 API 调用方。
      if (request.method !== 'GET') { response.writeHead(405); response.end(); return; }
      const hostname = new URL(`http://${request.headers.host}`).hostname;
      const origin = request.headers.origin;
      if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname) || (origin && origin !== `http://${request.headers.host}` && !origin.startsWith('dsh-app://'))) { response.writeHead(403); response.end(); return; }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ url: `http://127.0.0.1:${store.get().port}/#admin=${store.get().adminKey}` }));
    } });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const store = openStore();
  const gateway = createGateway({ store });
  await gateway.listen();
  console.log(`统一模型池：http://127.0.0.1:${store.get().port}/v1`);
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => { void gateway.close(); });
}
