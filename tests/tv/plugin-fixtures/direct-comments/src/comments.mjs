export async function fetchDanmakuComments(fingerprint, context, _fields, match) {
  if (match || !fingerprint.title) throw Error('Expected a direct fingerprint');
  const { title, episodeNumber, prefixMd5 } = fingerprint;
  return [
    { timeSeconds: 2, text: [title, episodeNumber, prefixMd5?.slice(0, 4), context.locale].join(' ') },
    { timeSeconds: 3, text: 'blocked' },
  ];
}

export async function filterDanmakuComments(comments, rules) {
  return comments.filter(comment => !rules.some(rule => rule.enabled && rule.pattern === comment.text));
}
