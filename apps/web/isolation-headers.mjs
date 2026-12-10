/** Older engines need require-corp to expose shared memory to decoder workers. */
export function setIsolationHeaders(request, response) {
  const agent = request.headers['user-agent'] ?? '';
  const chromium = Number(/\b(?:Chrome|HeadlessChrome|Chromium)\/(\d+)/.exec(agent)?.[1]);
  const firefox = Number(/\bFirefox\/(\d+)/.exec(agent)?.[1]);
  const credentialless = (chromium >= 96 && !/Android.*\bOPR\//.test(agent))
    || (firefox >= 119 && !/Android/.test(agent));
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Embedder-Policy', credentialless ? 'credentialless' : 'require-corp');
  response.appendHeader('Vary', 'User-Agent');
}
