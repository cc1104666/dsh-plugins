import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');

export function validateConfig(input) {
  if (!input || !Array.isArray(input.sources) || !Array.isArray(input.pools)) throw new Error('需要平台和模型池列表');
  if (input.sources.length > 64 || input.pools.length > 512) throw new Error('平台或模型池过多');
  const ids = new Set();
  const sources = input.sources.map((source) => {
    if (!/^[a-z0-9_-]{1,64}$/.test(source.id) || ids.has(source.id)) throw new Error('平台 ID 重复或不合法');
    ids.add(source.id);
    const url = new URL(source.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('平台地址必须是无凭据的 HTTP(S) Base URL');
    if (!['none', 'workbuddy', 'trae', 'custom'].includes(source.auth)) throw new Error('未知鉴权类型');
    return { id: source.id, name: String(source.name || source.id).slice(0, 80), baseUrl: url.href.replace(/\/+$/, ''), enabled: source.enabled !== false, auth: source.auth, apiKey: source.auth === 'custom' ? String(source.apiKey || '') : '' };
  });
  const poolIds = new Set();
  const pools = input.pools.map((pool) => {
    if (typeof pool.id !== 'string' || !pool.id.trim() || pool.id.length > 200 || poolIds.has(pool.id)) throw new Error('模型池 ID 重复或为空');
    poolIds.add(pool.id);
    if (!Array.isArray(pool.members) || pool.members.length > 128) throw new Error('模型池成员不合法');
    const membersSeen = new Set();
    const members = pool.members.map((member) => {
      if (!ids.has(member.source) || typeof member.model !== 'string' || !member.model.trim() || member.model.length > 200) throw new Error('成员的平台或模型不合法');
      const key = JSON.stringify([member.source, member.model]);
      if (membersSeen.has(key)) throw new Error('模型池中有重复成员');
      membersSeen.add(key);
      return { source: member.source, model: member.model, enabled: member.enabled !== false };
    });
    return { id: pool.id, enabled: pool.enabled !== false, members };
  });
  return { sources, pools };
}

export function openStore(directory = join(dshHome, 'plugin-data', 'dsh-model-pool')) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'config.json');
  let saved;
  try { saved = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    saved = {
      port: 44110, apiKey: randomBytes(32).toString('base64url'), adminKey: randomBytes(32).toString('base64url'),
      sources: [
        { id: 'workbuddy', name: 'WorkBuddy 国内', baseUrl: 'http://127.0.0.1:43910/v1', auth: 'workbuddy', enabled: true },
        { id: 'trae', name: 'Trae 国内', baseUrl: 'http://127.0.0.1:43810/v1', auth: 'trae', enabled: true },
        { id: 'notrack', name: 'NoTrack', baseUrl: 'http://127.0.0.1:43691/v1', auth: 'none', enabled: true },
        { id: 'lightvela', name: 'LightVela', baseUrl: 'http://127.0.0.1:43720/v1', auth: 'none', enabled: true },
        { id: 'teleai', name: 'TeleAI 星辰', baseUrl: 'http://127.0.0.1:43692/v1', auth: 'none', enabled: true },
      ], pools: [], teleaiSourceAdded: true,
    };
    writeFileSync(file, JSON.stringify(saved, null, 2), { flag: 'wx', mode: 0o600 });
  }
  if (!Number.isInteger(saved.port) || saved.port < 1024 || saved.port > 65535 || typeof saved.apiKey !== 'string' || saved.apiKey.length < 32 || typeof saved.adminKey !== 'string' || saved.adminKey.length < 32) throw new Error('统一出口配置损坏');
  validateConfig(saved);
  // 只迁移一次：保留现有密钥、池和顺序，用户之后主动移除的平台不再自动加回。
  if (!saved.teleaiSourceAdded) {
    const before = readFileSync(file, 'utf8');
    const next = structuredClone(saved);
    if (!next.sources.some(source => source.id === 'teleai')) {
      next.sources.push({ id: 'teleai', name: 'TeleAI 星辰', baseUrl: 'http://127.0.0.1:43692/v1', auth: 'none', enabled: true });
    }
    next.teleaiSourceAdded = true;
    validateConfig(next);
    writeFileSync(join(directory, `config.pre-teleai.${randomBytes(8).toString('hex')}.bak`), before, { flag: 'wx', mode: 0o600 });
    const temp = join(directory, `config.${randomBytes(8).toString('hex')}.tmp`);
    writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
    if (readFileSync(file, 'utf8') !== before) throw new Error('配置迁移期间被其他进程修改，请重试');
    renameSync(temp, file);
    saved = next;
  }
  const revision = () => createHash('sha256').update(JSON.stringify(saved)).digest('hex');
  return {
    file,
    get: () => structuredClone(saved),
    revision,
    save(input, expected) {
      if (expected !== revision()) throw Object.assign(new Error('配置已被其他页面修改，请重新加载'), { status: 409 });
      const merged = { ...input, sources: input.sources.map((source) => ({ ...source, apiKey: source.apiKey === null ? saved.sources.find((old) => old.id === source.id)?.apiKey || '' : source.apiKey })) };
      const next = { ...saved, ...validateConfig(merged) };
      const temp = join(directory, `config.${randomBytes(8).toString('hex')}.tmp`);
      writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
      renameSync(temp, file);
      saved = next;
    },
    key(source) {
      if (source.auth === 'none') return '';
      if (source.auth === 'custom') return source.apiKey;
      const key = JSON.parse(readFileSync(join(dshHome, 'plugin-data', `dsh-connect-${source.auth}-sentinel`, 'bridge.json'), 'utf8')).apiKey;
      if (typeof key !== 'string' || key.length < 32) throw new Error('平台桥接密钥无效');
      return key;
    },
  };
}
