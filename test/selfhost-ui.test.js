// 自建中转前端守护：源码/打包产物含三模式与安全提示，旧 host 缺 selfhost 字段时仍返回安全默认值。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../client/index.jsx', import.meta.url), 'utf8');
const bundle = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
const decodedBundle = bundle.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
const { DEFAULT_TUNNEL_CONFIG, redactStatus, tunnelRunState } = await import('../client/api.js');

test('自建中转前端：三模式按钮、配置表单、固定入口说明均已进入源码与打包产物', () => {
  for (const needle of ['modeSelfhost', 'selfhostCfg', 'saveSelfhostTunnel', 'selfhostRunningHint', 'SELFHOST_DOC_URL', 'selfhostSummary']) {
    assert.ok(source.includes(needle), `client/index.jsx 缺少 ${needle}`);
  }
  for (const text of ['自建中转', '公网 HTTPS 入口', 'SSH 私钥路径', 'Self-hosted', '自己ホスト']) {
    assert.ok(decodedBundle.includes(text), `client/client.js 缺少文案：${text}（改源码后是否忘记 node client/build.mjs？）`);
  }
  assert.ok(source.includes("https://github.com/1xplore/dsh-pocket-self-hosted/blob/main/docs/SELF-HOSTED.md"), '文档链接指向本 fork');
  assert.match(source, /DISABLE_UPSTREAM_UPDATE = true/, '禁用会覆盖本 fork 的上游 npm 一键更新检查');
  assert.ok(source.includes('if (isDesktop || DISABLE_UPSTREAM_UPDATE) return;'), '更新检查在请求上游 registry 前退出');
  assert.match(source, /tunnelRunningMode === 'quick' \?[^\n]+wanEphemeralWarn/, '仅随机域名显示“临时链接/勿收藏”警告');
  assert.ok(source.includes("tunnelRunningMode === 'selfhost' ? h('div'"), '自建中转运行中显示固定入口安全提示');
  assert.ok(bundle.includes('status?.tunnelActiveMode'), '运行模式读取使用可选链，兼容旧 host');
});

test('redactStatus：自建中转字段通过状态契约，缺字段时有完整默认值', () => {
  const fallback = redactStatus({});
  assert.deepEqual(fallback.tunnelConfig, DEFAULT_TUNNEL_CONFIG, '旧 host / 空状态回退到默认配置');
  assert.deepEqual(fallback.tunnelConfig.selfhost, { publicUrl: '', sshTarget: '', sshPort: 22, identityFile: '', remotePort: 18081 });
  assert.equal(fallback.tunnelActiveMode, null);
  const status = redactStatus({
    tunnelActiveMode: 'selfhost',
    tunnelUrl: 'https://pocket.example.com',
    tunnelConfig: { mode: 'selfhost', hostname: '', tokenSet: false, selfhost: { publicUrl: 'https://pocket.example.com', sshTarget: 'admin@example.com', sshPort: 22, identityFile: '', remotePort: 18081 } },
  });
  assert.equal(status.tunnelActiveMode, 'selfhost');
  assert.equal(status.tunnelConfig.mode, 'selfhost');
  assert.equal(status.tunnelConfig.selfhost.sshTarget, 'admin@example.com');
  assert.equal(Object.isFrozen(DEFAULT_TUNNEL_CONFIG.selfhost), true, '默认嵌套对象不可被 UI 意外修改');
});

test('tunnelRunState：自建运行中修改入口/端口/私钥会提示需重开；旧 host 仍能识别运行中的 quick', () => {
  const selfhost = { publicUrl: 'https://old.example.com', sshTarget: 'admin@example.com', sshPort: 22, identityFile: '/home/a/.ssh/relay', remotePort: 18081 };
  const base = {
    tunnelRunning: true,
    tunnelUrl: selfhost.publicUrl,
    tunnelActiveMode: 'selfhost',
    tunnelConfig: { mode: 'selfhost', hostname: '', tokenSet: false, selfhost: { ...selfhost } },
    tunnelActiveConfig: { mode: 'selfhost', selfhost: { ...selfhost } },
  };
  assert.deepEqual(tunnelRunState(base), { runningMode: 'selfhost', configChanged: false, takeEffect: false }, '未修改配置无需重开');
  for (const [key, value] of [['publicUrl', 'https://new.example.com'], ['sshPort', 2222], ['remotePort', 18082], ['sshTarget', 'other@example.com'], ['identityFile', '/home/a/.ssh/other']]) {
    const st = { ...base, tunnelConfig: { ...base.tunnelConfig, selfhost: { ...selfhost, [key]: value } } };
    const rs = tunnelRunState(st);
    assert.equal(rs.takeEffect, true, `运行中修改 ${key} 应提示重开`);
    assert.equal(rs.runningMode, 'selfhost');
  }
  const switched = { ...base, tunnelConfig: { mode: 'quick', hostname: '', tokenSet: false, selfhost: { ...selfhost } } };
  assert.equal(tunnelRunState(switched).takeEffect, true, '运行中切换模式应提示');
  assert.equal(tunnelRunState({ ...base, tunnelUrl: null, tunnelActiveMode: null, tunnelActiveConfig: null }).takeEffect, false, '未运行不提示');

  // 旧 host：没有 tunnelActiveMode/Config；正在运行的 quick URL 不能被新保存的 named 配置误认成“已生效”。
  const legacy = { tunnelRunning: true, tunnelUrl: 'https://abc-def.trycloudflare.com', tunnelConfig: { mode: 'named', hostname: 'pocket.example.com', tokenSet: true } };
  const legacyRun = tunnelRunState(legacy);
  assert.equal(legacyRun.runningMode, 'quick', '从 trycloudflare URL 推断实际运行 quick');
  assert.equal(legacyRun.takeEffect, true, '旧 host 保存 named 后仍会提示需重开');
  assert.equal(tunnelRunState({ tunnelUrl: 'https://pocket.example.com', tunnelConfig: { mode: 'named', hostname: 'pocket.example.com', tokenSet: true } }).takeEffect, false, '旧 host 固定域名正常运行不误报');

  const namedBase = { tunnelUrl: 'https://a.example.com', tunnelActiveMode: 'named', tunnelConfig: { mode: 'named', hostname: 'b.example.com', tokenSet: true }, tunnelActiveConfig: { mode: 'named', hostname: 'a.example.com' } };
  assert.equal(tunnelRunState(namedBase).takeEffect, true, '命名隧道运行中改域名应提示重开');
});
