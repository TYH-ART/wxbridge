import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createCodexBridgeRuntime } from '../../src/runtime/bootstrap.js';
import { HarnessRelay } from '../../src/services/harness_relay.js';

async function setup(t: TestContext) {
  const owner = 'me@im.wechat';
  const token = 'a'.repeat(64);
  let now = 100;
  const sent: string[][] = [];
  const relay = new HarnessRelay(owner, token, ':memory:', async (to, text) => {
    sent.push([to, text]);
    return true;
  }, () => now);
  t.after(() => relay.stop());
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const addr = relay.server.address();
  assert(addr && typeof addr === 'object');
  const post = (path: string, body: object, key = token) => fetch('http://127.0.0.1:' + addr.port + '/ilink/bot/' + path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify(body),
  });
  const scope = JSON.stringify([owner, owner]);
  const route = (text: string, id = '1') => relay.handle(scope, text, id);
  assert.equal(await route('普通笔记'), null);
  assert.match(await route('大肥鱼'), /未连接/);
  const poll = post('getupdates', {});
  for (let i = 0; i < 100; i++) {
    if ((await route('大肥鱼')).includes('来了')) break;
    await new Promise(r => setTimeout(r, 10));
  }
  return { owner, sent, relay, route, poll, post, advance: (ms: number) => { now += ms; } };
}

test('Harness only forwards owner DMs, acknowledges once and routes replies and proactive text to that owner', async t => {
  const { owner, sent, relay, route, poll, post, advance } = await setup(t);
  assert.equal((await post('getupdates', {}, 'wrong')).status, 403);
  assert.equal(await relay.handle(JSON.stringify(['room', owner]), '大肥鱼', 'a'), null);
  assert.match(await route('退出聊天'), /暂停/);
  const { services: { bridgeCoordinator } } = createCodexBridgeRuntime({
    obsidianMemoSink: {
      enabled: true,
      isAllowedSender: id => id === owner,
      write: async () => { throw new Error('must not save a chat message as a note'); },
    },
    wxBridgeChat: relay,
  });
  const routed = await bridgeCoordinator.handleInboundEvent({
    platform: 'weixin', externalScopeId: owner, text: '你好',
    metadata: { weixin: { senderId: owner, messageId: '1' } },
  });
  assert.deepEqual(routed.messages, []);
  const first = await (await poll).json() as any;
  assert.equal(first.msgs[0].item_list[0].text_item.text, '你好');
  assert.equal(await route('你好'), '');
  assert.equal(await route('第二条', '2'), '');
  const second = await (await post('getupdates', { get_updates_buf: first.get_updates_buf })).json() as any;
  assert.equal(second.msgs[0].item_list[0].text_item.text, '第二条');
  const send = async (id: string, to = first.msgs[0].from_user_id) => {
    const res = await post('sendmessage', { msg: { to_user_id: to, client_id: id,
      item_list: [{ type: 1, text_item: { text: '回复' } }] } });
    return (await res.json() as any).ret;
  };
  assert.notEqual(await send('bad', 'other'), 0);
  assert.equal(await send('out1'), 0);
  assert.equal(await send('out1'), 0);
  advance(600000);
  assert.equal(await route('新的笔记'), null);
  assert.equal(await send('proactive'), 0);
  assert.match(await route('退出聊天'), /暂停/);
  assert.notEqual(await send('after'), 0);
  assert.deepEqual(sent, [[owner, '回复'], [owner, '回复']]);
});

test('standalone WeChat greetings and exits switch modes without matching note prefixes', async t => {
  const { route, poll } = await setup(t);
  for (const [i, greeting] of ['在吗？', '在', '干啥呢', '你好！', '嗨～', 'Hi', '哈喽'].entries()) {
    assert.match(await route(['退下吧', '滚！', '拜拜~', '撤吧', '晚安', '再见', '先不聊了'][i]!), /暂停/);
    for (const note of ['在公司开会', '你好世界', '滚动更新', '今天想说拜拜', '在吗？帮我记一下']) {
      assert.equal(await route(note), null);
    }
    assert.equal(await route(greeting, 'g' + i), '');
    assert.equal(await route('滚动更新', 'n' + i), '');
  }
  assert.match(await route('退出聊天'), /暂停/);
  assert.equal((await poll).status, 200);
});
