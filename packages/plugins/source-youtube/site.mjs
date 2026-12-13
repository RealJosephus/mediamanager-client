import { siteWorkspace } from '../site-workspace.mjs';

const home = mode => mode === 'mobile' ? 'https://m.youtube.com/' : 'https://www.youtube.com/';

function layout(input, mode) {
  const url = new URL(input);
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)) {
    url.hostname = new URL(home(mode)).hostname;
  }
  return url.href;
}

function address(input, mode) {
  const value = input.trim();
  if (!value) throw Error('Enter a search term or a YouTube link');
  const shared = value.match(/https?:\/\/[^\s]+/i)?.[0];
  if (!shared) {
    if (/^[A-Za-z][\w+.-]*:/.test(value)) throw Error('Enter an HTTPS YouTube link');
    return home(mode) + 'results?search_query=' + encodeURIComponent(value);
  }
  const url = new URL(shared);
  if (!/^(?:youtu\.be|(?:[a-z0-9-]+\.)*youtube\.com)$/.test(url.hostname) ||
      url.username || url.password || url.port) throw Error('Use a YouTube address');
  url.protocol = 'https:';
  if (url.hostname === 'youtu.be' && /^\/[\w-]{11}\/?$/.test(url.pathname)) {
    const watch = new URL('watch', home(mode));
    watch.search = url.search;
    watch.searchParams.set('v', url.pathname.split('/')[1]);
    watch.hash = url.hash;
    return watch.href;
  }
  return url.href;
}

export function openWorkspace(values, context) {
  return siteWorkspace({
    initialMedia: values.initialMedia,
    title: 'YouTube', following: 'Subscriptions', phone: 'mobile', address, layout,
    links: mode => ({
      home: home(mode), following: home(mode) + 'feed/subscriptions', history: home(mode) + 'feed/history',
      account: home(mode) + 'account', signIn: home(mode) + 'signin',
    }),
  }, context);
}
