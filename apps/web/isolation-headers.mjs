/** Older engines need require-corp to expose shared memory to decoder workers. */
export function embedderPolicy(agent = '') {
  const chromium = Number(/\b(?:Chrome|HeadlessChrome|Chromium)\/(\d+)/.exec(agent)?.[1]);
  const firefox = Number(/\bFirefox\/(\d+)/.exec(agent)?.[1]);
  const credentialless = (chromium >= 96 && !/Android.*\bOPR\//.test(agent))
    || (firefox >= 119 && !/Android/.test(agent));
  return credentialless ? 'credentialless' : 'require-corp';
}

export function setIsolationHeaders(request, response) {
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Embedder-Policy', embedderPolicy(request.headers['user-agent']));
  response.appendHeader('Vary', 'User-Agent');
}
