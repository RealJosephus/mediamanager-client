import type { ScopedStorage } from '@mediamanager/plugin-sdk';

function canonical(tags: readonly string[]) {
  if (!Array.isArray(tags) || tags.length > 32 || tags.some(tag => typeof tag !== 'string'
      || tag.length > 63 || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(tag))) throw Error('Invalid language');
  return Intl.getCanonicalLocales(tags.map(tag => {
    const locale = new Intl.Locale(tag);
    if (locale.baseName !== locale.toString()) throw Error('Invalid language');
    return locale.baseName;
  }));
}

export function webLanguages(storage: ScopedStorage, ui: string) {
  const key = 'website-languages';
  let fallback: string;
  try { fallback = new Intl.Locale(ui.replaceAll('_', '-')).baseName; }
  catch { fallback = 'en-US'; }
  let preferred: string[] = [];
  let loaded: Promise<void> | undefined;
  async function load() {
    const saved = await storage.get(key);
    try { preferred = canonical(JSON.parse(saved ?? '[]')); }
    catch { preferred = []; }
  }
  return async (next?: readonly string[]) => {
    await (loaded ??= load());
    if (next !== undefined) {
      const tags = canonical(next);
      if (tags.length) await storage.set(key, JSON.stringify(tags));
      else await storage.delete(key);
      preferred = tags;
    }
    return { followInterface: !preferred.length, tags: preferred.length ? [...preferred] : [fallback] };
  };
}

export function languageHeader(tags: readonly string[]) {
  return tags.map((tag, index) => index ? tag + ';q=' +
    ((100 - index * (tags.length > 10 ? 3 : 10)) / 100).toString() : tag).join(', ');
}

// Apply before document scripts, including when a site uses its own player.
export function languageScript(tags: readonly string[]) {
  return '(()=>{const languages=Object.freeze(' + JSON.stringify(tags) + ');' +
    'try{Object.defineProperties(Navigator.prototype,{' +
    'language:{configurable:true,enumerable:true,get:()=>languages[0]},' +
    'languages:{configurable:true,enumerable:true,get:()=>languages}})}catch{}})();';
}
