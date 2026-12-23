import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { isInputField, isUiFieldVisible, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

export async function tunerDiscovery(t) {
  const socket = createSocket('udp4');
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  t.after(() => new Promise(resolve => socket.close(resolve)));
  const packets = [];
  let available = false;
  socket.on('message', (message, remote) => {
    if (!available) return;
    packets.push(message);
    const reply = Buffer.alloc(14);
    reply[1] = 3;
    // Multiple response packets from a single adapter are legal.
    socket.send(reply, remote.port, remote.address);
    socket.send(reply, remote.port, remote.address);
  });
  const origin = 'http://127.0.0.1';
  const options = {
    discoveryAddress: '127.0.0.1', discoveryPort: socket.address().port,
    async fetch(input, init) {
      init.signal.throwIfAborted();
      if (String(input) === origin + '/lineup.json') return Response.json([]);
      assert.equal(String(input), origin + '/discover.json');
      return Response.json({ FriendlyName: 'Living room', ModelNumber: 'HDHR5', DeviceID: 'C0FFEE',
        TunerCount: '2', BaseURL: origin, LineupURL: origin + '/lineup.json' });
    },
  };
  async function verify(owner, read) {
    available = true;
    try {
      const index = await owner.loadAdminState('live-sources');
      assert.ok(index.pages.some(item => item.value === 'live-discover'));
      assert.equal(index.values['TunerHosts:hdhomerun:AllowHWTranscoding'], true);
      assert.equal(index.values['TunerHosts:m3u:FallbackMaxStreamingBitrate'], 30000000);
      assert.equal(index.values['TunerHosts:m3u:ReadAtNativeFramerate'], false);
      const view = await owner.loadAdminState('live-discover');
      assert.ok(validateUiSchema(view.schema).valid);
      assert.equal(view.schema.sections.length, 1);
      const section = view.schema.sections[0];
      assert.match(section.title, /Living room/);
      assert.doesNotMatch(JSON.stringify(view), /127\.0\.0\.1|C0FFEE/);
      const draft = { ...view.values, [section.id + ':ImportFavoritesOnly']: true };
      const inputs = Object.fromEntries(section.fields.filter(field => isInputField(field) && isUiFieldVisible(field, draft))
        .map(field => [field.id, draft[field.id]]));
      const add = () => owner.performAdminAction('save:' + section.id, inputs, view.baselineSnapshot);
      assert.equal((await add()).outcome, 'completed');
      await assert.rejects(add(), /configuration-changed/);
      const tuners = (await read()).TunerHosts;
      assert.equal(tuners.length, 1);
      const [saved] = tuners;
      assert.equal(saved.FriendlyName, 'Living room');
      assert.equal(saved.DeviceId, 'C0FFEE');
      assert.equal(saved.Url, origin);
      assert.equal(saved.TunerCount, 2);
      assert.equal(saved.ImportFavoritesOnly, true);
      const after = await owner.loadAdminState('live-discover');
      assert.equal(after.schema.sections[0].fields[0].statusKey, 'server:noEntries');
      assert.ok(packets.length >= 3);
      assert.ok(packets.every(bytes => bytes.equals(packets[0])));
      const current = await owner.loadAdminState('live-sources');
      assert.equal((await owner.performAdminAction('remove:TunerHosts:0', {}, current.baselineSnapshot)).outcome, 'completed');
      assert.deepEqual((await read()).TunerHosts, []);
    } finally { available = false; }
  }
  return { options, verify };
}
