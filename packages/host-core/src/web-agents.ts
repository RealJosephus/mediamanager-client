// Start from the installed engine. Never store defaults: an engine update
// should update both templates unless the user has edited that mode.
export function browserAgents(supplied: string) {
  // Android WebView can put both the hardware model and the OS build here.
  // Use Chromium's reduced platform token even when the provider still ships a full UA.
  const clean = supplied.replace(/\([^()]*\bAndroid\b[^\r\n]*?\)(?=\s+AppleWebKit\/)/i, '(Linux; Android 10; K)')
    .replace(/\([^()]*\bAndroid\b[^()]*\)/i, '(Linux; Android 10; K)')
    .replace(/;\s*wv(?=\s*[;)])/gi, '').replace(' Version/4.0 Chrome/', ' Chrome/')
    .split(/\s+/).filter(part => !/^(?:AndroidWebView|WebView2?|WKWebView|EdgWebView2?|Tauri|Wry|MediaManager(?:-Client)?|dev\.mediamanager\.client)(?:\/|$)/i.test(part)).join(' ').trim();
  if (!validAgent(clean)) return;
  const ios = /\((?:iPhone|iPad|iPod)/.test(clean);
  const mac = /\(Macintosh;/.test(clean) && !/\bChrome\//.test(clean);
  const android = /\bAndroid\b/.test(clean);
  const desktop = ios || android ? clean.replace(/\([^()]*\)/, ios ? '(Macintosh; Intel Mac OS X 10_15_7)' : '(X11; Linux x86_64)')
    .replace(/ Mobile(?:\/[^ ]+)?(?= |$)/, '').replace(' EdgA/', ' Edg/') : clean;
  let mobile = android || ios ? clean : clean.replace(/\([^()]*\)/,
    mac ? '(iPhone; CPU iPhone OS like Mac OS X)' : '(Linux; Android 10; K)').replace(' Edg/', ' EdgA/');
  if (!/ Mobile(?:\/| |$)/.test(mobile)) {
    mobile = mobile.includes(' Safari/') ? mobile.replace(' Safari/', ' Mobile Safari/') : mobile + ' Mobile';
  }
  return { desktop, mobile };
}

export function validAgent(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() && /^[\x20-\x7e]{1,2048}$/.test(value);
}
