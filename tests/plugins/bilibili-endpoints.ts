import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { queryKey } from '../../packages/plugins/source-bilibili-api/query.mjs';

export const key = '0123456789abcdef'.repeat(2);
export const images = {
  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
};

export const bvid = 'BV1abcd12345';
const video = { bvid, aid: 123, title: '<em class="keyword">A</em> &amp; B', duration: '3:00', pic: '//i0.hdslb.com/poster.jpg',
  owner: { name: 'Author' }, pages: [{ cid: 1, duration: 100, part: 'One' }, { cid: 2, duration: 80, part: 'Two' }] };

// Both the portable module and the packaged TV VM exercise the same wire contract.
export function bilibiliEndpoints() {
  const state = { signed: 0, paired: false, wrongAccount: false, drm: false, redirect: 'https://passport.biligame.com',
    codes: [86101, 86090, 0], deadline: Math.floor(Date.now() / 1000) + 3600, host: 'cdn.bilivideo.com' };
  const respond = (url: URL, cookies?: Readonly<Record<string, string>>) => {
    assert.ok(!url.href.includes('private'));
    const ok = (data: unknown, code = 0) => Response.json({ code, data });
    if (url.hostname === 'passport.bilibili.com') {
      assert.equal(cookies, undefined);
      if (url.pathname.endsWith('/generate')) return ok({ qrcode_key: key,
        url: url.origin + '/h5-app/passport/login/scan?navhide=1&qrcode_key=' + key });
      assert.equal(url.pathname, '/x/passport-login/web/qrcode/poll');
      assert.equal(url.searchParams.get('qrcode_key'), key);
      const code = state.codes.shift();
      if (code !== 0) return ok({ code });
      state.paired = true;
      return ok({ code, url: state.redirect + '/crossDomain?DedeUserID=42&DedeUserID__ckMd5=hash&SESSDATA=private%2Ctest&bili_jct=csrf' });
    }
    assert.equal(url.hostname, 'api.bilibili.com');
    if (url.pathname === '/x/frontend/finger/spi') {
      assert.equal(cookies, undefined);
      return ok({ b_3: 'device3', b_4: 'device4' });
    }
    assert.equal(cookies?.buvid3, 'device3');
    assert.equal(cookies?.SESSDATA, state.paired ? 'private%2Ctest' : undefined);
    if (url.pathname === '/x/web-interface/nav') return ok({ wbi_img: images, mid: state.wrongAccount ? 23 : 42,
      uname: state.paired ? 'Viewer' : '', isLogin: state.paired }, state.paired ? 0 : -101);
    if (url.pathname === '/x/web-interface/popular') {
      assert.equal(url.searchParams.get('pn'), '2');
      return ok({ list: [video], no_more: true });
    }
    if (url.pathname === '/x/web-interface/view') {
      assert.ok(url.searchParams.get('bvid') === bvid || url.searchParams.get('aid') === '123');
      return ok(video);
    }
    const [query, signature] = url.search.slice(1).split('&w_rid=');
    assert.equal(signature, createHash('md5').update(query + queryKey(images)).digest('hex'));
    state.signed++;
    if (url.pathname === '/x/web-interface/wbi/search/type') {
      assert.equal(url.searchParams.get('keyword'), 'A & B');
      return ok({ result: [video], numPages: 12 });
    }
    assert.equal(url.pathname, '/x/player/wbi/playurl');
    assert.equal(url.searchParams.get('cid'), '2');
    assert.equal(url.searchParams.get('bvid'), bvid);
    const media = (name: string, offset = 0) => 'https://' + state.host + '/' + name + '.m4s?deadline=' + (state.deadline + offset);
    return ok({ is_drm: state.drm, dash: {
      audio: [{ id: 30280, baseUrl: media('audio', 20), bandwidth: 192000, codecs: 'mp4a.40.2' }],
      video: [{ id: 80, base_url: media('avc'), bandwidth: 4000000, codecid: 7, width: 1920, height: 1080, frame_rate: '30000/1001' },
        { id: 80, baseUrl: media('hevc'), bandwidth: 2000000, codecid: 12, width: 1920, height: 1080, frameRate: '30000/1001' },
        { id: 64, baseUrl: media('small'), bandwidth: 1200000, codecid: 7, width: 1280, height: 720, frameRate: '30' }],
    } });
  };
  return { state, respond };
}
