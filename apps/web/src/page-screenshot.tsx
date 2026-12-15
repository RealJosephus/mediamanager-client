import { message as t } from '@mediamanager/i18n';
import { useMemo, useState } from 'react';
import { Modal } from './modal';

export function PageScreenshot({ png, close }: { png: string; close(): void }) {
  const [status, report] = useState('');
  const file = useMemo(() => {
    const bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0));
    return new File([bytes], 'Screenshot-' + new Date().toISOString().replaceAll(':', '-').slice(0, 19) + '.png', { type: 'image/png' });
  }, [png]);
  async function save() {
    try {
      if (navigator.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
        await navigator.share({ files: [file] });
      } else {
        const link = document.createElement('a');
        link.download = file.name;
        link.href = URL.createObjectURL(file);
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      }
    } catch (reason) {
      if (!(reason instanceof DOMException && reason.name === 'AbortError')) report(t('workspace:actionFailed'));
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': file })]);
      report(t('common:copied'));
    } catch { report(t('workspace:copyFailed')); }
  }
  return <Modal title={t('workspace:pageCapture')} className="page-capture" onCancel={close}>
    <img alt={t('workspace:pageCapture')} src={'data:image/png;base64,' + png} />
    {status && <p role="status">{status}</p>}
    <div>
      <button className="secondary" onClick={close}>{t('common:close')}</button>
      {typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function' &&
        <button className="secondary" onClick={() => void copy()}>{t('common:copy')}</button>}
      <button className="primary" onClick={() => void save()}>{t('workspace:saveImage')}</button>
    </div>
  </Modal>;
}
