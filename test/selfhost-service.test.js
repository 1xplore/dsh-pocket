// 自建中转：service 生命周期、SSH 进程退出后的自愈，以及插件入口的配置/启动/恢复。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createPocketService } from '../lib/service.mjs';
import { apply } from '../lib/index.js';
import { POCKET_ENDPOINTS } from '../client/api.js';

const SELFHOST = {
  publicUrl: 'https://pocket.example.com',
  sshTarget: 'admin@203.0.113.10',
  sshPort: 22,
  identityFile: '/home/demo/.ssh/pocket_ed25519',
  remotePort: 18081,
};

async function waitFor(check, message, tries = 100) {
  for (let i = 0; i < tries; i++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail(message);
}

function stubProxy() {
  return { port: 3081, close: async () => {} };
}

test('service selfhost：以配置启动 SSH 入口，固定 URL/QR、activeMode 与手动停止', async () => {
  const events = [];
  let exitCb = null;
  const service = createPocketService({
    dshPort: 3080,
    port: 3081,
    getTunnelConfig: () => ({ mode: 'selfhost', hostname: '', token: '', selfhost: SELFHOST }),
    internals: {
      lanIPv4: () => '192.168.1.50',
      lanCandidates: async () => ['192.168.1.50'],
      encodeQr: async (text) => `data:qr;${text}`,
      createProxy: async () => stubProxy(),
      startSelfhostTunnel: async ({ config, port, onPhase }) => {
        events.push({ config, port });
        onPhase('starting');
        return {
          url: config.publicUrl,
          kind: 'selfhost',
          kill: () => events.push('kill'),
          onExit: (cb) => { exitCb = cb; return () => {}; },
        };
      },
    },
  });

  assert.equal(await service.startTunnel(), SELFHOST.publicUrl);
  assert.equal(events[0].port, 3081, 'SSH -R 指向实际本地代理端口');
  assert.deepEqual(events[0].config, SELFHOST, '配置原样交给连接器');
  assert.equal(typeof exitCb, 'function');

  let st = await service.status();
  assert.equal(st.tunnelRunning, true);
  assert.equal(st.tunnelUrl, SELFHOST.publicUrl);
  assert.equal(st.tunnelActiveMode, 'selfhost');
  assert.deepEqual(st.tunnelActiveConfig, { mode: 'selfhost', selfhost: SELFHOST }, '状态带运行中配置快照（无密钥）');
  assert.equal(st.tunnelQr, `data:qr;${SELFHOST.publicUrl}`, '固定入口生成二维码');
  assert.equal(st.tunnelConfig.mode, 'selfhost');
  assert.deepEqual(st.tunnelConfig.selfhost, SELFHOST);

  service.stopTunnel();
  st = await service.status();
  assert.equal(st.tunnelRunning, false);
  assert.equal(st.tunnelUrl, null);
  assert.equal(st.tunnelActiveMode, null);
  assert.ok(events.includes('kill'), '手动停止会终止 SSH 子进程');
  await service.dispose();
});

test('service selfhost：SSH 进程退出后自动重连，稳定运行一个窗口后重置重建预算', async () => {
  let starts = 0;
  let exitCb = null;
  const service = createPocketService({
    dshPort: 3080,
    port: 3081,
    getTunnelConfig: () => ({ mode: 'selfhost', selfhost: SELFHOST }),
    healthMaxRestarts: 1,
    healthRestartBackoffMs: [0],
    healthStableMs: 30,
    healthCheckIntervalMs: 60_000,
    internals: {
      lanIPv4: () => '192.168.1.50',
      lanCandidates: async () => ['192.168.1.50'],
      encodeQr: async () => 'data:qr',
      createProxy: async () => stubProxy(),
      startSelfhostTunnel: async () => {
        starts += 1;
        return { url: SELFHOST.publicUrl, kind: 'selfhost', kill() {}, onExit: (cb) => { exitCb = cb; return () => {}; } };
      },
    },
  });
  await service.startTunnel();
  assert.equal(starts, 1);

  exitCb(255); // 模拟网络断开导致 ssh 退出
  await waitFor(() => starts === 2, 'SSH 退出后未自动重建');
  assert.equal((await service.status()).tunnelUrl, SELFHOST.publicUrl, '重建后地址保持不变');

  await delay(60); // 超过 healthStableMs：稳定窗口重置预算（最大只允许 1 次连续重建）
  exitCb(255);
  await waitFor(() => starts === 3, '稳定运行后重建预算未重置');

  service.stopTunnel();
  await service.dispose();
});

async function mountPlugin(t, fakeStarts, shared = {}) {
  const dir = shared.dir ?? await mkdtemp(join(tmpdir(), 'dshp-selfhost-'));
  shared.dir = dir;
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  let handler = null;
  let cleanup = null;
  let proxyReady = false;
  const logger = { info(message) { if (String(message).includes('proxy ready')) proxyReady = true; }, warn() {}, error() {} };
  const ctx = {
    webServer: { port: 3080 },
    connection: { rpc: { handle: (_channel, fn) => { handler = fn; return () => {}; } } },
    get: () => undefined,
    logger: () => logger,
    effect: (cb) => { cleanup = cb(); },
  };
  apply(ctx, {}, {
    createProxy: async () => stubProxy(),
    startTunnel: async () => { throw new Error('自建模式不应启动 cloudflared'); },
    startNamedTunnel: async () => { throw new Error('自建模式不应启动 named cloudflared'); },
    startSelfhostTunnel: async ({ config, port, onPhase }) => {
      onPhase('starting');
      fakeStarts.push({ config, port });
      return { url: config.publicUrl, kind: 'selfhost', kill() {}, onExit() { return () => {}; } };
    },
    lanIPv4: () => '192.168.1.2',
    lanCandidates: async () => ['192.168.1.2'],
    encodeQr: async (text) => `data:qr;${text}`,
  });
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await cleanup?.();
  };
  t.after(async () => {
    await dispose();
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await waitFor(() => proxyReady, 'plugin entry did not start proxy');
  return {
    dir,
    dispose,
    call: async (endpoint, payload = {}) => {
      assert.equal(typeof handler, 'function', 'pocket RPC not registered');
      return handler(endpoint, payload);
    },
  };
}

test('插件入口：自建中转 RPC 保存/启动/停止，固定入口不轮换 PIN，重启后自动恢复', async (t) => {
  const fakeStarts = [];
  const first = await mountPlugin(t, fakeStarts);

  let st = await first.call(POCKET_ENDPOINTS.status, {});
  assert.equal(st.ok, true);
  assert.equal(st.value.tunnelConfig.mode, 'quick', '默认随机域名');
  const originalPin = st.value.accessToken;
  assert.match(originalPin, /^\d{8}$/, '默认公网 PIN');

  // 保存校验失败必须是原子的：不能 mode 已经切换到 selfhost/named，字段却还是旧的。
  const badFromQuick = await first.call(POCKET_ENDPOINTS.tunnelSetConfig, { mode: 'selfhost', publicUrl: 'http://insecure.example.com', sshTarget: 'admin@example.com' });
  assert.equal(badFromQuick.ok, false);
  let afterBad = await first.call(POCKET_ENDPOINTS.status, {});
  assert.equal(afterBad.value.tunnelConfig.mode, 'quick', '自建 URL 校验失败后模式仍为 quick');
  assert.equal(afterBad.value.tunnelConfig.selfhost.publicUrl, '', '失败保存不写入半套自建配置');
  const badNamed = await first.call(POCKET_ENDPOINTS.tunnelSetConfig, { mode: 'named', hostname: 'localhost', token: '12345678' });
  assert.equal(badNamed.ok, false);
  afterBad = await first.call(POCKET_ENDPOINTS.status, {});
  assert.equal(afterBad.value.tunnelConfig.mode, 'quick', '固定域名校验失败后模式仍为 quick');
  assert.equal(afterBad.value.tunnelConfig.hostname, '', '失败保存不写入非法域名');

  const saved = await first.call(POCKET_ENDPOINTS.tunnelSetConfig, { mode: 'selfhost', ...SELFHOST, publicUrl: 'HTTPS://Pocket.Example.com/' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.value.tunnelConfig.mode, 'selfhost');
  assert.deepEqual(saved.value.tunnelConfig.selfhost, { ...SELFHOST, publicUrl: 'https://pocket.example.com' });
  assert.equal(saved.value.tunnelConfig.selfhost.identityFile, SELFHOST.identityFile);

  const bad = await first.call(POCKET_ENDPOINTS.tunnelSetConfig, { mode: 'selfhost', publicUrl: 'http://insecure.example.com' });
  assert.equal(bad.ok, false, '明文 HTTP 入口被 RPC 拒绝');
  assert.match(bad.error.message, /HTTPS/);
  assert.equal((await first.call(POCKET_ENDPOINTS.status, {})).value.tunnelConfig.selfhost.publicUrl, 'https://pocket.example.com', '非法保存不污染旧配置');
  assert.equal((await first.call(POCKET_ENDPOINTS.status, {})).value.tunnelConfig.mode, 'selfhost', '已保存的自建模式保持');

  const started = await first.call(POCKET_ENDPOINTS.tunnelStart, { disclaimer: true });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.value.tunnelRunning, true);
  assert.equal(started.value.tunnelUrl, 'https://pocket.example.com');
  assert.equal(started.value.tunnelActiveMode, 'selfhost');
  assert.equal(started.value.tunnelQr, 'data:qr;https://pocket.example.com');
  assert.equal(fakeStarts.length, 1);
  assert.equal(fakeStarts[0].port, 3081);
  assert.equal(fakeStarts[0].config.sshTarget, SELFHOST.sshTarget);
  assert.equal(started.value.accessToken, originalPin, '固定自建入口就绪时不自动轮换公网 PIN');

  const markerPath = join(first.dir, 'dsh-pocket', 'tunnel-auto.json');
  await waitFor(async () => /"at"\s*:/.test(await readFile(markerPath, 'utf8').catch(() => '')), '未写入自动恢复标记');

  // 模拟 DSH 退出：dispose 保留标记，新进程重新读取设置并自动拉起 SSH。
  await first.dispose();
  assert.ok(/"at"\s*:/.test(await readFile(markerPath, 'utf8')), 'dispose 后保留自动恢复标记');
  const second = await mountPlugin(t, fakeStarts, { dir: first.dir });
  await waitFor(() => fakeStarts.length === 2, '重启后未自动恢复自建中转');
  const restored = await second.call(POCKET_ENDPOINTS.status, {});
  assert.equal(restored.value.tunnelRunning, true);
  assert.equal(restored.value.tunnelActiveMode, 'selfhost');
  assert.equal(restored.value.tunnelUrl, 'https://pocket.example.com');
  const stopped = await second.call(POCKET_ENDPOINTS.tunnelStop, {});
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.tunnelRunning, false);
  assert.equal(stopped.value.tunnelActiveMode, null);
  await waitFor(async () => !(await readFile(markerPath, 'utf8').catch(() => null)), '手动停止后应删除恢复标记');
});
