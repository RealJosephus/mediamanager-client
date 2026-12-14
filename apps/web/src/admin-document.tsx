import { message as localText } from '@mediamanager/i18n';
import { convertFileSrc, isTauri } from '@tauri-apps/api/core';
import type { SourceAdminState } from '@mediamanager/plugin-sdk';
import { useMessages } from '@mediamanager/i18n/react';
import { Modal } from './modal';
import { useEffect, useRef, useState } from 'react';
import frameHtml from './settings-frame.html?raw';

type SettingsDocument = NonNullable<SourceAdminState['document']>;
type Pending = { respond(error?: string): void; value: string; fields: string[] };

export function AdminDocument({ editor, value, save, resource, disabled }: {
  disabled?: boolean; editor: SettingsDocument; value: unknown; save(value: string): Promise<boolean>;
  resource(reference: string, kind: 'script' | 'style'): Promise<string>;
}) {
  const t = useMessages();
  const frame = useRef<HTMLIFrameElement>(null);
  const snapshot = useRef(value);
  snapshot.current = value;
  const loadResource = useRef(resource);
  loadResource.current = resource;
  const pending = useRef<Pending | undefined>(undefined);
  const [proposal, setProposal] = useState<Pending>();
  const [saving, setSaving] = useState(false);
  const [blocked, setBlocked] = useState(false);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const native = isTauri();
    const url = native ? convertFileSrc('editor', 'settings-frame') :
      URL.createObjectURL(new Blob([frameHtml], { type: 'text/html;charset=utf-8' }));
    let port: MessagePort | undefined;
    function connect(event: MessageEvent) {
      const child = element?.contentWindow;
      if (!child || event.source !== child || event.origin !== 'null' || event.data !== 'settings-ready' || port) return;
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = ({ data }) => {
        if (data?.type === 'blocked') { setBlocked(true); port?.close(); return; }
        const id: unknown = data?.id;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return;
        const respond = (error?: string) => port?.postMessage({ id, error });
        try {
          if (data.method === 'resource' && typeof data.value?.reference === 'string'
            && (data.value.kind === 'script' || data.value.kind === 'style')) {
            void loadResource.current(data.value.reference, data.value.kind).then(text => port?.postMessage({ id, value: text }),
              () => respond(localText('admin:noPage')));
            return;
          }
          const current = JSON.parse(String(snapshot.current));
          if (data.method === 'read') { port?.postMessage({ id, value: current }); return; }
          if (data.method !== 'save' || pending.current || !data.value || typeof data.value !== 'object' || Array.isArray(data.value)) {
            respond(localText('admin:noRequest')); return;
          }
          const value = JSON.stringify(data.value);
          if (new TextEncoder().encode(value).length > 1024 * 1024) { respond(localText('admin:tooLarge')); return; }
          const next = JSON.parse(value);
          const fields = [...new Set([...Object.keys(current), ...Object.keys(next)])]
            .filter(key => JSON.stringify(current[key]) !== JSON.stringify(next[key]));
          if (!fields.length) { respond(); return; }
          pending.current = { respond, value, fields };
          setProposal(pending.current);
        } catch { respond(localText('admin:invalidConfig')); }
      };
      child.postMessage({ type: 'settings-open', html: editor.html, adapter: editor.adapterScript }, '*', [channel.port2]);
    }
    window.addEventListener('message', connect);
    element.src = url;
    return () => {
      window.removeEventListener('message', connect);
      pending.current?.respond(localText('admin:closed'));
      pending.current = undefined;
      port?.close();
      if (!native) URL.revokeObjectURL(url);
    };
  }, [editor.html, editor.adapterScript]);

  async function finish(accept: boolean) {
    const request = pending.current;
    if (!request || saving) return;
    setSaving(true);
    try { request.respond(accept && await save(request.value) ? undefined : localText('admin:rejected')); }
    finally { pending.current = undefined; setProposal(undefined); setSaving(false); }
  }
  return <section className="admin-fields">
    <p>{t('admin:plugin', { origin: '\u2068' + editor.origin + '\u2069' })}</p>
    <iframe inert={disabled} ref={frame} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" title={editor.title}
      style={{ width: '100%', minHeight: '55vh', border: 0 }} />
    {blocked && <p role="alert">{t('admin:nativeBridge')}</p>}
    {proposal && <Modal alert title={t('admin:pluginReview')} onCancel={() => void finish(false)}>
      <ul>{proposal.fields.map(key => <li key={key}><bdi>{key}</bdi></li>)}</ul>
      <div className="library-detail-actions">
        <button autoFocus className="secondary" type="button" disabled={saving} onClick={() => void finish(false)}>{t('common:cancel')}</button>
        <button className="primary" type="button" disabled={saving || disabled} onClick={() => void finish(true)}>{t('admin:apply')}</button>
      </div>
    </Modal>}
  </section>;
}
