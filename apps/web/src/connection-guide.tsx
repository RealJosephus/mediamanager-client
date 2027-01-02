import { useMessages } from '@mediamanager/i18n/react';
import type { ConnectionForm } from '@mediamanager/app-state/connection-form';
import { ConnectionSteps } from './server-login';
import { createDeviceId, type openLibrarySource } from './library-source';
import { localizeConnectionGuide, type SourceConnectionGuide } from '@mediamanager/plugin-sdk';
import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './icon';

function Example({ text }: { text: string }) {
  const t = useMessages(), code = useRef<HTMLElement>(null);
  const [result, setResult] = useState<'copied' | 'failed'>();
  async function copy() {
    try { await navigator.clipboard.writeText(text); setResult('copied'); }
    catch {
      const field = code.current;
      if (!field) return;
      const range = field.ownerDocument.createRange();
      range.selectNodeContents(field);
      const selection = field.ownerDocument.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      setResult('failed');
    }
  }
  return <div className="guide-example">
    <code dir="ltr" ref={code}>{text}</code>
    <button type="button" className="secondary" onClick={() => void copy()}>
      <Icon name={result === 'copied' ? 'check' : 'copy'} size={15} />
      <span aria-live="polite">{t(result === 'copied' ? 'common:copied' : 'common:copy')}</span>
    </button>
    {result === 'failed' && <span role="alert">{t('workspace:copyFailed')}</span>}
  </div>;
}

export function ConnectionGuide({ guide, locale, topicId, select, close, source, pluginId, slot, revision, flow }: {
  flow: ConnectionForm;
  slot?: { address?: string; deviceId: string; slotId: string }; revision?: string;
  source?: ReturnType<typeof openLibrarySource>; pluginId: string;
  guide: SourceConnectionGuide; locale: string; topicId?: string; select(id?: string): void; close(): void;
}) {
  const t = useMessages();
  const { title, topics } = localizeConnectionGuide(guide, locale);
  const topic = topics.find(row => row.id === topicId);
  const { cancel } = flow;
  useLayoutEffect(() => { cancel(); }, [topicId, cancel]);
  const panel = useRef<HTMLElement>(null);
  const previous = useRef<string>(undefined);
  const launch = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    const target = topicId && previous.current === topicId ? launch.current : !topicId && previous.current
      ? Array.from(node.querySelectorAll('button')).find(item => item.dataset.topic === previous.current) : undefined;
    node.closest('dialog[data-scroll-heading]')?.scrollTo(0, 0);
    node.closest('.connection-body')?.scrollTo(0, 0);
    if (target) { target.focus(); target.scrollIntoView({ block: 'nearest' }); }
    else node.querySelector('h3')?.focus({ preventScroll: true });
    previous.current = topicId;
  }, [topicId, flow.active]);
  if (flow.active) return <ConnectionSteps flow={flow} locale={locale} />;
  const instructions = (steps: (typeof topics)[number]['steps']) => <ol>
    {steps.map((step, index) => <li key={step.id}>
      <span aria-hidden="true">{index + 1}</span>
      <div><p dir="auto">{step.text}</p>{step.example && <Example text={step.example} />}</div>
    </li>)}
  </ol>;
  return <section className="connection-guide" ref={panel}>
    <h3 tabIndex={-1} dir="auto">{topic?.title ?? title}</h3>
    {topic?.action && source && slot?.address && revision && <button ref={launch} className="primary" type="button" onClick={() => flow.begin({
      beginConnectionFlow: request => source.call('beginConnectionFlow', request),
      submitConnectionFlow: (id, revision, values) => source.call('submitConnectionFlow', id, revision, values),
      cancelConnectionFlow: id => source.call('cancelConnectionFlow', id),
    }, { id: createDeviceId(), deviceId: slot.deviceId, address: slot.address!, pluginId, guideTopic: topic.id,
      admin: { slotId: slot.slotId, revision } })}>
      {topic.action.label}</button>}
    {topic ? <>
      {instructions(topic.steps.slice(0, topic.details?.at))}
      {topic.details && <details key={topic.id}>
        <summary dir="auto">{topic.details.label}</summary>
        {instructions(topic.steps.slice(topic.details.at))}
      </details>}
    </> : <div className="guide-topics">
      {topics.map(row => <button key={row.id} type="button" className="guide-row" data-topic={row.id}
        onClick={() => select(row.id)}><bdi>{row.title}</bdi><Icon name="chevron-right" size={16} /></button>)}
    </div>}
    <div className="login-actions">
      {topic && <button type="button" className="secondary" onClick={() => select()}>{t('admin:back', { name: title })}</button>}
      <button type="button" className="primary" onClick={close}>{t('common:done')}</button>
    </div>
  </section>;
}
