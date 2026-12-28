import { useMessages } from '@mediamanager/i18n/react';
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

export function ConnectionGuide({ guide, locale, topicId, select, close }: {
  guide: SourceConnectionGuide; locale: string; topicId?: string; select(id?: string): void; close(): void;
}) {
  const t = useMessages();
  const { title, topics } = localizeConnectionGuide(guide, locale);
  const topic = topics.find(row => row.id === topicId);
  const panel = useRef<HTMLElement>(null);
  const previous = useRef<string>(undefined);
  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    const target = !topicId && previous.current
      ? Array.from(node.querySelectorAll('button')).find(item => item.dataset.topic === previous.current) : undefined;
    node.closest('.connection-body')?.scrollTo(0, 0);
    if (target) { target.focus(); target.scrollIntoView({ block: 'nearest' }); }
    else node.querySelector('h3')?.focus({ preventScroll: true });
    previous.current = topicId;
  }, [topicId]);
  return <section className="connection-guide" ref={panel}>
    <h3 tabIndex={-1} dir="auto">{topic?.title ?? title}</h3>
    {topic ? <ol key={topic.id}>
      {topic.steps.map((step, index) => <li key={step.id}>
        <span aria-hidden="true">{index + 1}</span>
        <div><p dir="auto">{step.text}</p>{step.example && <Example text={step.example} />}</div>
      </li>)}
    </ol> : <div className="guide-topics">
      {topics.map(row => <button key={row.id} type="button" className="guide-row" data-topic={row.id}
        onClick={() => select(row.id)}><bdi>{row.title}</bdi><Icon name="chevron-right" size={16} /></button>)}
    </div>}
    <div className="login-actions">
      {topic && <button type="button" className="secondary" onClick={() => select()}>{t('admin:back', { name: title })}</button>}
      <button type="button" className="primary" onClick={close}>{t('common:done')}</button>
    </div>
  </section>;
}
