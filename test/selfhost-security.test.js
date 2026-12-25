// 自建中转安全回归：上游 nginx 若回显恶意 Host: localhost，HTTPS 转发仍必须走公网 PIN。
// 对应代码审查发现：源地址是 127.0.0.1 + Host 被改成 loopback 会把请求判为本机免密。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { createPocketProxy, classifyHost, policyHost, FORWARDED_PUBLIC_HOST } from '../lib/proxy.mjs';

function reqFrom(remoteAddress, headers = {}) {
  return { socket: { remoteAddress }, headers };
}

test('policyHost：X-Forwarded-Proto=https 或 CF-Connecting-IP 使伪造的 loopback/lan Host 强制 public', () => {
  for (const host of ['localhost', '127.0.0.1:3081', '192.168.1.50:3081', 'mypc.local']) {
    assert.equal(classifyHost(policyHost(reqFrom('127.0.0.1', { 'x-forwarded-proto': 'https' }), host)), 'public', `HTTPS 转发 + ${host} 只能按公网处理`);
    assert.equal(classifyHost(policyHost(reqFrom('127.0.0.1', { 'cf-connecting-ip': '203.0.113.9' }), host)), 'public', `边缘 IP 头 + ${host} 只能按公网处理`);
  }
  assert.equal(policyHost(reqFrom('127.0.0.1', { 'x-forwarded-proto': 'https' }), 'pocket.example.com'), 'pocket.example.com', '正常公网 Host 原样保留');
  assert.equal(policyHost(reqFrom('127.0.0.1', { 'x-forwarded-proto': 'https' }), 'localhost'), FORWARDED_PUBLIC_HOST);
  assert.equal(policyHost(reqFrom('127.0.0.1', { 'x-forwarded-proto': 'http' }), 'localhost'), 'localhost', '未声明 HTTPS 的普通本机访问不受影响');
  assert.equal(policyHost(reqFrom('127.0.0.1'), 'localhost'), 'localhost', '无转发头时保留原有 loopback 行为');
  assert.equal(policyHost(reqFrom('127.0.0.1', { 'x-forwarded-proto': 'https', 'cf-connecting-ip': '203.0.113.9' }), 'localhost'), FORWARDED_PUBLIC_HOST, '两个信号同时存在也不变');
});

function requestWithHost(port, path, hostHeader, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers: { host: hostHeader, accept: 'text/html', ...extraHeaders } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('真实代理链路：自建 nginx 若把 Host 改成 localhost，HTTPS 转发仍看不到上游（lanAuthEnabled=false 也不降级）', async () => {
  let upstreamHits = 0;
  const up = createServer((req, res) => { upstreamHits += 1; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('UPSTREAM_REACHED'); });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const PUBLIC_PIN = '22224444';
  const LAN_PIN = '11113333';
  const proxy = await createPocketProxy({
    port: 0,
    host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    auth: {
      sessionKey: 'selfhost-downgrade-test',
      getToken: (host) => classifyHost(host) === 'public' ? PUBLIC_PIN : LAN_PIN,
      // 模拟用户关闭「局域网访问密码」；public 仍必须验证。
      isProtected: (host) => classifyHost(host) === 'public' ? true : false,
    },
  });
  try {
    const forged = { 'x-forwarded-proto': 'https', 'cf-connecting-ip': '203.0.113.9' };
    for (const host of ['localhost', '127.0.0.1:3081', '192.168.1.50:3081']) {
      const page = await requestWithHost(proxy.port, '/', host, forged);
      assert.equal(page.status, 200);
      assert.ok(page.body.includes('pocket-login'), `Host=${host} 应回到公网验证页`);
      assert.ok(!page.body.includes('UPSTREAM_REACHED'), `Host=${host} 不在签名 cookie 前到达上游`);
    }
    const api = await requestWithHost(proxy.port, '/api/rpc', 'localhost', { ...forged, accept: 'application/json' });
    assert.equal(api.status, 401, 'API 未认证仍 401');
    assert.equal(upstreamHits, 0, '降级 Host + HTTPS 转发不得命中上游');

    // 普通本机访问（无转发头）保持原行为，不能误伤“本机免密”。
    const local = await requestWithHost(proxy.port, '/', '127.0.0.1:3081');
    assert.equal(local.status, 200);
    assert.equal(local.body, 'UPSTREAM_REACHED', '真正本机直连仍可到上游');
    assert.equal(upstreamHits, 1);
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});
