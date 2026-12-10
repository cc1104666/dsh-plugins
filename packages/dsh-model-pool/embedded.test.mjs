import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const root = new URL('.', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('providers.lock.json', root), 'utf8'));
const metadata = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));

test('独立包包含五个平台完整发行文件，摘要一致且入口不依赖原插件包', () => {
  assert.equal(manifest.length, 5);
  for (const provider of manifest) {
    assert.equal(metadata.dependencies?.[provider.name], undefined);
    for (const file of provider.files) {
      assert.match(file.path, /^providers\/[a-z-]+\//);
      assert.equal(createHash('sha256').update(readFileSync(new URL(file.path, root))).digest('hex'), file.sha256, file.path);
    }
  }
  for (const name of ['workbuddy', 'trae', 'notrack', 'lightvela', 'teleai']) {
    const entry = metadata.exports['./' + name];
    assert.ok(entry.startsWith('./providers/'));
    assert.ok(existsSync(new URL(entry, root)));
  }
});

test('单个客户端入口内置全部平台模块，无需加载另外五个客户端包', () => {
  const definitions = [];
  const loader = { load(definition) { definitions.push(definition); } };
  runInNewContext(readFileSync(new URL('client.js', root), 'utf8'), { window: { __ModuleLoader__: loader } });
  assert.equal(definitions.length, 1);
  assert.equal(definitions[0].id, 'dsh-model-pool');
  const source = readFileSync(new URL('client.js', root), 'utf8');
  for (const provider of manifest) assert.ok(source.includes(`// Embedded ${provider.name}@${provider.version}`));
  assert.ok(source.includes("const factory = providerFactories.get(id)"));
});
