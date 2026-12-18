import { useDeviceFormats } from '@mediamanager/i18n/react';
import type { ComponentProps, ReactNode, Ref } from 'react';
import { Icon } from './icon';
import { formatTransferSize } from './download-size';
import { moveInGrid } from './gamepad-navigation';
import './media-file-list.css';

export function MediaFileList({ ref, className, children }: {
  ref?: Ref<HTMLUListElement>; className: string; children: ReactNode;
}) {
  return <ul className={'media-file-list ' + className} ref={ref} onKeyDown={moveInGrid}>{children}</ul>;
}

/** Only the transfer control toggles pause. A playable file opens across its full row. */
export function MediaFileRow({ itemKey, readerEntry, title, subtitle, artwork, action, toggleOnly, accessory, labelId, feedback, children, ...props }: {
  itemKey: string; readerEntry?: string;
  title: string; subtitle?: string; artwork?: ReactNode; action: ComponentProps<'button'>; toggleOnly?: boolean;
  accessory?: ReactNode; labelId?: string; feedback?: ReactNode; children?: ReactNode;
} & Omit<ComponentProps<'li'>, 'title'>) {
  const label = <span className="media-file-label" id={labelId}>
    <strong dir="auto" title={title}>{title}</strong>
    {subtitle && subtitle !== title && <bdi title={subtitle}>{subtitle}</bdi>}
    {children}
  </span>;
  return <li className="media-file-row" {...props}>
    <button type="button" data-item-key={itemKey} data-reader-entry={readerEntry}
      className={toggleOnly ? 'mm-icon-button download-toggle' : 'media-file-open'} {...action}>
      {artwork ?? <span className="play-disc"><Icon name="play" /></span>}
      {!toggleOnly && label}
    </button>
    {toggleOnly && label}
    {accessory}
    {feedback}
  </li>;
}

export function MediaFileStatus({ bytes, total, children }: { bytes: number; total?: number | null; children: ReactNode }) {
  const { formatLocale } = useDeviceFormats();
  return <span className="media-file-status">
    <span>{children}</span>
    {(bytes > 0 || !!total) && <bdi>{formatTransferSize(bytes, total, formatLocale)}</bdi>}
  </span>;
}
