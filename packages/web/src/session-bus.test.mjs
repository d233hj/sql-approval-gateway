/**
 * Session hand-over tests (DESIGN §4.3).
 *
 * Runs with Node's built-in test runner against the real `session-bus.ts`
 * (Node 24 strips the types):
 *
 *   node --test packages/web/src/session-bus.test.mjs
 *
 * The transport is an in-process pair of channels: a message posted on one is
 * delivered to the other's listeners (never back to the sender), which mirrors
 * a BroadcastChannel shared by two console documents.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from './session-bus.ts';

function createTransportPair() {
  const listenersA = new Set();
  const listenersB = new Set();

  const deliver = (listeners, message) => {
    for (const listener of [...listeners]) {
      queueMicrotask(() => listener(message));
    }
  };

  const transportA = {
    postMessage(message) {
      deliver(listenersB, message);
    },
    subscribe(listener) {
      listenersA.add(listener);
      return () => listenersA.delete(listener);
    },
    close() {
      listenersA.clear();
    },
  };
  const transportB = {
    postMessage(message) {
      deliver(listenersA, message);
    },
    subscribe(listener) {
      listenersB.add(listener);
      return () => listenersB.delete(listener);
    },
    close() {
      listenersB.clear();
    },
  };
  return [transportA, transportB];
}

function createDocument(transport, token = null) {
  const doc = { token, adopted: [], closed: [] };
  doc.bus = new SessionBus(transport, {
    getToken: () => doc.token,
    setToken: (next) => {
      doc.token = next;
    },
    onAdopted: (next) => doc.adopted.push(next),
    onClosed: (reason) => doc.closed.push(reason),
  });
  doc.bus.start();
  return doc;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('已解锁的会话把令牌交给第二个面板，第二个面板不再需要密码', async () => {
  const [a, b] = createTransportPair();
  const docA = createDocument(a);
  const docB = createDocument(b);

  docA.token = 'token-from-password-grant';
  docA.bus.announce();
  await settle();

  const adopted = await docB.bus.adopt(200);
  assert.equal(adopted, 'token-from-password-grant');
  assert.equal(docB.token, 'token-from-password-grant');
  assert.deepEqual(docB.adopted, ['token-from-password-grant']);
  assert.deepEqual(docB.closed, []);
});

test('没有兄弟面板时 adopt 超时返回 null', async () => {
  const [a] = createTransportPair();
  const docA = createDocument(a);
  assert.equal(docA.token, null);
  assert.equal(await docA.bus.adopt(50), null);
});

test('后启动的面板用 ask 找到已持有会话的兄弟面板', async () => {
  const [a, b] = createTransportPair();
  const docA = createDocument(a);
  docA.token = 'existing-session';
  // No announcement this time: the late document must ask.
  const docB = createDocument(b);

  assert.equal(await docB.bus.adopt(200), 'existing-session');
  assert.equal(docB.token, 'existing-session');
});

test('接管后的面板自己也成为持有者（原持有者消失后仍能交接）', async () => {
  // One shared hub of three documents, so any pair can reach each other.
  const listeners = new Map();
  const makeTransport = (id) => ({
    postMessage(message) {
      for (const [otherId, listener] of listeners) {
        if (otherId !== id) queueMicrotask(() => listener(message));
      }
    },
    subscribe(listener) {
      listeners.set(id, listener);
      return () => listeners.delete(id);
    },
    close() {
      listeners.delete(id);
    },
  });

  const docA = createDocument(makeTransport('a'));
  const docB = createDocument(makeTransport('b'));
  const docC = createDocument(makeTransport('c'));

  docA.token = 'shared-session';
  docA.bus.announce();
  await settle();
  assert.equal(await docB.bus.adopt(200), 'shared-session');

  await settle();
  assert.equal(await docC.bus.adopt(200), 'shared-session');
  assert.equal(docC.token, 'shared-session');
  assert.equal(docA.token, 'shared-session');
});

test('已有有效令牌的面板不会被别人的令牌覆盖', async () => {
  const [a, b] = createTransportPair();
  const docA = createDocument(a);
  const docB = createDocument(b);
  docB.token = 'own-session';

  docA.token = 'other-session';
  docA.bus.announce();
  await settle();

  assert.equal(docB.token, 'own-session');
  assert.deepEqual(docB.adopted, []);
});

test('网关锁定广播：兄弟面板立即丢弃令牌并收到 locked', async () => {
  const [a, b] = createTransportPair();
  const docA = createDocument(a, 'session-1');
  const docB = createDocument(b, 'session-1');

  docA.bus.close('locked');
  await settle();

  assert.equal(docA.token, null);
  assert.equal(docB.token, null);
  assert.deepEqual(docB.closed, ['locked']);
});

test('会话失效广播：兄弟面板丢弃令牌并收到 invalid', async () => {
  const [a, b] = createTransportPair();
  const docA = createDocument(a, 'session-1');
  const docB = createDocument(b, 'session-1');

  docA.bus.close('invalid');
  await settle();

  assert.equal(docB.token, null);
  assert.deepEqual(docB.closed, ['invalid']);
});

test('忽略来源不同的广播消息', async () => {
  const [a, b] = createTransportPair();
  const docA = createDocument(a);
  const docB = createDocument(b);

  a.postMessage({ source: 'something-else', type: 'token', token: 'evil' });
  a.postMessage({ source: 'sag-console-session', type: 'token', token: '' });
  await settle();

  assert.equal(docB.token, null);
  assert.deepEqual(docB.adopted, []);
});

test('stop 会结束等待并关闭监听', async () => {
  const [a] = createTransportPair();
  const docA = createDocument(a);
  const pending = docA.bus.adopt(500);
  docA.bus.stop();
  assert.equal(await pending, null);
});
