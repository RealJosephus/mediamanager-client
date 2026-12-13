import { siteWorkspace } from '../site-workspace.mjs';

const home = 'https://www.bilibili.com/';

function layout(input, mode) {
  const url = new URL(input);
  if (['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'].includes(url.hostname)) {
    url.hostname = mode === 'mobile' ? 'm.bilibili.com' : 'www.bilibili.com';
  }
  return url.href;
}

function address(input) {
  const value = input.trim();
  if (!value) throw Error('Enter a search term, a video ID or a Bilibili link');
  if (/^(BV[A-Za-z0-9]{10}|av\d+)$/.test(value)) return home + 'video/' + value + '/';
  if (/^(ep|ss)\d+$/.test(value)) return home + 'bangumi/play/' + value;
  const shared = value.match(/https?:\/\/[^\s]+/i)?.[0];
  if (!shared) {
    if (/^[A-Za-z][\w+.-]*:/.test(value)) throw Error('Enter an HTTPS Bilibili link');
    return 'https://search.bilibili.com/all?keyword=' + encodeURIComponent(value);
  }
  const url = new URL(shared);
  if (!/^(?:b23\.tv|(?:[a-z0-9-]+\.)*bilibili\.com)$/.test(url.hostname)
      || url.username || url.password || url.port) throw Error('Use a Bilibili address');
  url.protocol = 'https:';
  return url.href;
}

export function openWorkspace(values, context) {
  return siteWorkspace({
    initialMedia: values.initialMedia,
    title: 'Bilibili', following: 'Following', phone: 'hybrid-watch', address, layout,
    links: mode => ({
      home, following: 'https://t.bilibili.com/', history: home + 'history', account: 'https://space.bilibili.com/',
      signIn: 'https://passport.bilibili.com/login?gourl=' + encodeURIComponent(layout(home, mode)),
    }),
  }, context);
}
