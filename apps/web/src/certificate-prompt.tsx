import { message as t } from '@mediamanager/i18n';
import type { CertificateChallenge } from '@mediamanager/host-core/web-engine';
import { useRef, useState } from 'react';
import { Modal } from './modal';
import { Icon } from './transport';
import './certificate-prompt.css';

const reasons = {
  expired: 'workspace:certificateExpired',
  early: 'workspace:certificateEarly',
  revoked: 'workspace:certificateRevoked',
  mismatch: 'workspace:certificateMismatch',
  invalid: 'workspace:certificateInvalid',
} as const;

export function CertificatePrompt({ challenge, answer }: {
  challenge: CertificateChallenge; answer(allow: boolean): Promise<void>;
}) {
  const submitted = useRef(false);
  const [busy, setBusy] = useState(false);
  function finish(allow: boolean) {
    if (submitted.current) return;
    submitted.current = true;
    setBusy(true);
    void answer(allow);
  }
  const title = t('workspace:certificateTitle');
  return <Modal alert hideTitle className="certificate-prompt" title={title} onCancel={() => finish(false)}>
    <h2><span className="certificate-warning"><Icon name="warning" size={22} /></span>{title}</h2>
    <div className="certificate-body">
      <bdi dir="ltr">{challenge.host}</bdi>
      <p>{t(reasons[challenge.reason] ?? reasons.invalid)}<br />{t('workspace:certificateRisk')}</p>
      <p>{t(challenge.fingerprint ? 'workspace:certificateServerScope' : 'workspace:certificateBrowserScope')}</p>
      {challenge.fingerprint && <details>
        <summary>{t('workspace:certificateFingerprint')}</summary>
        <code dir="ltr">{challenge.fingerprint}</code>
      </details>}
    </div>
    <div className="certificate-actions">
      <button className="primary" autoFocus disabled={busy} onClick={() => finish(false)}>{t('common:cancel')}</button>
      <button className="secondary" disabled={busy} onClick={() => finish(true)}>{t('workspace:certificateContinue')}</button>
    </div>
  </Modal>;
}
