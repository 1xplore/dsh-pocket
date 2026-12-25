// 自建中转（SSH 反向隧道）连接器单元测试：参数、校验、失败信息与进程生命周期。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  SELFHOST_DEFAULTS,
  normalizeSelfhostPublicUrl,
  normalizeSelfhostTarget,
  normalizeSelfhostIdentityFile,
  normalizeSelfhostConfig,
  buildSelfhostSshArgs,
  summarizeSshFailure,
  startSelfhostTunnel,
} from '../lib/selfhost.mjs';

const BASE_CONFIG = {
  publicUrl: 'https://pocket.example.com',
  sshTarget: 'admin@203.0.113.10',
  sshPort: 2222,
  identityFile: '/home/demo/.ssh/pocket_ed25519',
  remotePort: 18081,
};

function fakeSpawn(onSpawn) {
  let child = null;
  const calls = [];
  function spawnImpl(binary, args, options) {
    calls.push({ binary, args, options });
    child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = (signal) => {
      if (child.killed) return;
      child.killed = true;
      setImmediate(() => child.emit('exit', 0, signal ?? 'SIGTERM'));
    };
    if (onSpawn) setImmediate(() => onSpawn(child, calls[calls.length - 1]));
    return child;
  }
  return { spawnImpl, calls, get child() { return child; } };
}

test('selfhost 校验：HTTPS origin 归一化；拒绝明文 HTTP / 路径 / 查询 / 账号', () => {
  assert.equal(normalizeSelfhostPublicUrl(''), '');
  assert.equal(normalizeSelfhostPublicUrl('HTTPS://Pocket.Example.COM:443/'), 'https://pocket.example.com');
  assert.equal(normalizeSelfhostPublicUrl('https://pocket.example.com:8443'), 'https://pocket.example.com:8443');
  assert.throws(() => normalizeSelfhostPublicUrl('http://pocket.example.com'), /HTTPS/);
  assert.throws(() => normalizeSelfhostPublicUrl('https://pocket.example.com/sub'), /源站|origin/);
  assert.throws(() => normalizeSelfhostPublicUrl('https://pocket.example.com/?a=1'), /源站|origin/);
  assert.throws(() => normalizeSelfhostPublicUrl('https://user:pass@pocket.example.com'), /账号|credentials/);
  assert.throws(() => normalizeSelfhostPublicUrl('not a url'), /URL/);
});

test('selfhost 校验：SSH 目标格式与选项注入边界', () => {
  assert.equal(normalizeSelfhostTarget(''), '');
  assert.equal(normalizeSelfhostTarget(' admin@example.com '), 'admin@example.com');
  assert.equal(normalizeSelfhostTarget('pocket-alias'), 'pocket-alias');
  assert.equal(normalizeSelfhostTarget('user@::1'), 'user@::1');
  assert.throws(() => normalizeSelfhostTarget('-oProxyCommand=evil'), /SSH 目标/);
  assert.throws(() => normalizeSelfhostTarget('admin@host with space'), /SSH 目标/);
  assert.throws(() => normalizeSelfhostTarget('a@b@c'), /SSH 目标/);
  assert.throws(() => normalizeSelfhostTarget('user@host;rm'), /SSH 目标/);
});

test('selfhost 校验：端口 1–65535、私钥路径 ~ 展开、默认值保留', () => {
  assert.deepEqual(normalizeSelfhostConfig({}), { ...SELFHOST_DEFAULTS });
  const cfg = normalizeSelfhostConfig({ ...BASE_CONFIG, sshTarget: 'admin@example.com', identityFile: '~/keys/pocket' });
  assert.equal(cfg.sshPort, 2222);
  assert.equal(cfg.remotePort, 18081);
  assert.equal(cfg.identityFile, join(homedir(), 'keys/pocket'));
  assert.equal(normalizeSelfhostIdentityFile('~'), homedir());
  assert.equal(normalizeSelfhostConfig({ ...BASE_CONFIG, sshPort: '' }).sshPort, 22);
  for (const bad of [0, 65536, 1.5, 'abc', -1]) {
    assert.throws(() => normalizeSelfhostConfig({ ...BASE_CONFIG, sshPort: bad }), /SSH 端口/);
    assert.throws(() => normalizeSelfhostConfig({ ...BASE_CONFIG, remotePort: bad }), /服务器回环端口/);
  }
});

test('buildSelfhostSshArgs：只出站密钥认证，严格回环远端转发，目标放在最后', () => {
  const args = buildSelfhostSshArgs(BASE_CONFIG, { localPort: 3081 });
  for (const opt of ['BatchMode=yes', 'ExitOnForwardFailure=yes', 'StrictHostKeyChecking=accept-new', 'ServerAliveInterval=20', 'ServerAliveCountMax=3', 'Compression=no']) {
    assert.ok(args.includes(opt), `包含 ${opt}`);
  }
  assert.ok(args.includes('-N') && args.includes('-T'));
  assert.equal(args[args.indexOf('-p') + 1], '2222');
  assert.equal(args[args.indexOf('-i') + 1], BASE_CONFIG.identityFile);
  assert.equal(args[args.indexOf('-R') + 1], '127.0.0.1:18081:127.0.0.1:3081');
  assert.equal(args[args.length - 1], BASE_CONFIG.sshTarget, 'ssh 目标必须位于所有选项之后');
  assert.ok(!args.some((a) => /ProxyCommand|RemoteCommand/i.test(a)));
  const noKey = buildSelfhostSshArgs({ ...BASE_CONFIG, identityFile: '' }, { localPort: 3081 });
  assert.ok(!noKey.includes('-i'));
  assert.ok(!noKey.includes('IdentitiesOnly=yes'));
  assert.throws(() => buildSelfhostSshArgs({}, { localPort: 3081 }), /SSH 目标/);
  assert.throws(() => buildSelfhostSshArgs(BASE_CONFIG, { localPort: 0 }), /本地代理端口/);
});

test('summarizeSshFailure：丢弃 debug/安全警告，仅保留可读错误并限长', () => {
  const raw = [
    '** WARNING: connection is not using a post-quantum key exchange algorithm.',
    'debug1: Local connections to LOCALHOST:1080 forwarded',
    'Authenticated to 203.0.113.10 ([203.0.113.10]:22) using "publickey".',
    'Error: remote port forwarding failed for listen port 18081',
    'debug1: pledge: network',
  ].join('\n');
  const summary = summarizeSshFailure(raw);
  assert.equal(summary, 'Error: remote port forwarding failed for listen port 18081');
  assert.equal(summarizeSshFailure('x'.repeat(800), { maxLength: 20 }).length, 20);
  assert.equal(summarizeSshFailure(''), '');
});

test('startSelfhostTunnel：只认 remote forward success，就绪后可上报退出', async () => {
  const phases = [];
  const fake = fakeSpawn((child) => {
    child.stderr.write('debug1: Authenticated to host\n');
    child.stderr.write('debug1: remote forward success for: listen 127.0.0.1:18081, connect 127.0.0.1:3081\n');
  });
  const handle = await startSelfhostTunnel({ config: BASE_CONFIG, port: 3081, spawnImpl: fake.spawnImpl, onPhase: (p) => phases.push(p), startupTimeoutMs: 1000 });
  assert.equal(handle.url, BASE_CONFIG.publicUrl);
  assert.equal(handle.kind, 'selfhost');
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].binary, 'ssh');
  assert.ok(fake.calls[0].args.includes('-N'));
  assert.deepEqual(phases, ['starting', 'ready']);
  const exits = [];
  const off = handle.onExit((code) => exits.push(code));
  fake.child.emit('exit', 255);
  assert.deepEqual(exits, [255]);
  off();
  fake.child.emit('exit', 255);
  assert.deepEqual(exits, [255], '取消订阅后不再收到退出');
});

test('startSelfhostTunnel：SSH 启动前退出时给出可读错误，不收 debug 行', async () => {
  const fake = fakeSpawn((child) => {
    child.stderr.write('debug1: Local version string OpenSSH_9.9\n');
    child.stderr.write('Error: remote port forwarding failed for listen port 18081\n');
    child.emit('exit', 255);
  });
  await assert.rejects(
    startSelfhostTunnel({ config: BASE_CONFIG, port: 3081, spawnImpl: fake.spawnImpl, startupTimeoutMs: 1000 }),
    (err) => /remote port forwarding failed for listen port 18081/.test(err.message) && !/debug1:/.test(err.message) && /SSH 反向隧道启动失败/.test(err.message),
  );
});

test('startSelfhostTunnel：handle.kill() 返回在 SSH 退出时兑现的 Promise', async () => {
  const fake = fakeSpawn((child) => child.stderr.write('debug1: remote forward success for: listen 127.0.0.1:18081\n'));
  const handle = await startSelfhostTunnel({ config: BASE_CONFIG, port: 3081, spawnImpl: fake.spawnImpl, startupTimeoutMs: 1000 });
  let resolved = false;
  const killed = handle.kill();
  assert.equal(typeof killed?.then, 'function', 'kill 返回可等待的 Promise');
  killed.then(() => { resolved = true; });
  assert.equal(resolved, false, '进程退出前不提前兑现');
  await killed;
  assert.equal(resolved, true);
});

test('startSelfhostTunnel：spawn ENOENT / abort / timeout 都拒绝而不是假装就绪', async () => {
  const enoent = fakeSpawn((child) => {
    const err = new Error('spawn ssh ENOENT');
    err.code = 'ENOENT';
    child.emit('error', err);
  });
  await assert.rejects(startSelfhostTunnel({ config: BASE_CONFIG, port: 3081, spawnImpl: enoent.spawnImpl }), /OpenSSH|SSH 客户端/);

  const silent = fakeSpawn(() => {});
  await assert.rejects(startSelfhostTunnel({ config: BASE_CONFIG, port: 3081, spawnImpl: silent.spawnImpl, startupTimeoutMs: 30 }), /超时|timed out/);

  const ac = new AbortController();
  const hanging = fakeSpawn(() => {});
  const p = startSelfhostTunnel({ config: BASE_CONFIG, port: 3081, spawnImpl: hanging.spawnImpl, signal: ac.signal, startupTimeoutMs: 1000 });
  setImmediate(() => ac.abort());
  await assert.rejects(p, /已取消|cancelled/);
});

test('startSelfhostTunnel：缺入口 URL / SSH 目标时在 spawn 前拒绝', async () => {
  let called = 0;
  await assert.rejects(startSelfhostTunnel({ config: { ...BASE_CONFIG, publicUrl: '' }, port: 3081, spawnImpl: () => { called += 1; } }), /公网入口 URL/);
  await assert.rejects(startSelfhostTunnel({ config: { ...BASE_CONFIG, sshTarget: '' }, port: 3081, spawnImpl: () => { called += 1; } }), /SSH 目标/);
  assert.equal(called, 0);
});
