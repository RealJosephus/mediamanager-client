import { formatProgressPercent } from '@mediamanager/i18n';
import { useDeviceFormats } from '@mediamanager/i18n/react';
import type { ComponentProps, ReactNode, Ref } from 'react';
import { Icon } from './icon';
import { formatTransferSize } from './download-size';
import { MediaProgress } from './media-progress';
import { HoverTitle } from './hover-title';
import { moveInGrid } from './gamepad-navigation';
import './media-file-list.css';

export function MediaFileList({ ref, className, children }: {
  ref?: Ref<HTMLUListElement>; className: string; children: ReactNode;
}) {
  return <ul className={'media-file-list ' + className} ref={ref} onKeyDown={moveInGrid}>{children}</ul>;
}

type FileLabel = { title: string; subtitle?: string; labelId?: string; fileName?: boolean; children?: ReactNode };

// Retain the end of the name as well as the extension to distinguish similar versions.
export function MediaFileName({ name }: { name: string }) {
  const suffix = /(?:[a-z0-9]{0,5}\.[a-z0-9]{1,4}|\.[a-z0-9]{5,10})$/i.exec(name);
  return <bdi className="media-file-name" title={name} aria-label={name}>
    <HoverTitle>{suffix?.index ? name.slice(0, suffix.index) : name}</HoverTitle>
    {!!suffix?.index && <bdi dir="ltr">{suffix[0]}</bdi>}
  </bdi>;
}

export function MediaFileLabel({ title, subtitle, labelId, fileName, children }: FileLabel) {
  return <span className="media-file-label" id={labelId}>
    <strong dir="auto" title={title}>{fileName ? <MediaFileName name={title} /> : title}</strong>
    {subtitle && subtitle !== title && <bdi title={subtitle}>{subtitle}</bdi>}
    {children}
  </span>;
}

export function MediaFileArtwork({ children }: { children?: ReactNode }) {
  return children ? <span className="local-file-thumb">{children}</span> : <span className="play-disc"><Icon name="play" /></span>;
}

/** Only the transfer control toggles pause. A playable file opens across its full row. */
export function MediaFileRow({ itemKey, readerEntry, title, subtitle, fileName, artwork, action, toggleOnly, accessory, labelId, feedback, children, ...props }: FileLabel & {
  itemKey: string; readerEntry?: string;
  artwork?: ReactNode; action: ComponentProps<'button'>; toggleOnly?: boolean;
  accessory?: ReactNode; feedback?: ReactNode;
} & Omit<ComponentProps<'li'>, 'title'>) {
  const label = <MediaFileLabel title={title} subtitle={subtitle} fileName={fileName} labelId={labelId}>{children}</MediaFileLabel>;
  return <li className="media-file-row" {...props}>
    <button type="button" data-item-key={itemKey} data-reader-entry={readerEntry}
      className={toggleOnly ? 'mm-icon-button download-toggle' : 'media-file-open'} {...action}>
      {toggleOnly ? artwork : <MediaFileArtwork>{artwork}</MediaFileArtwork>}
      {!toggleOnly && label}
    </button>
    {toggleOnly && label}
    {accessory}
    {feedback}
  </li>;
}

export function MediaFileStatus({ bytes, total, progress, children }: {
  bytes: number; total?: number | null; progress?: string; children: ReactNode;
}) {
  const { formatLocale } = useDeviceFormats();
  return <>
    <span className="media-file-status">
      <span>{children}{!!total && bytes < total && <> <bdi dir="ltr">{formatProgressPercent(bytes / total, formatLocale)}</bdi></>}</span>
      {(bytes > 0 || !!total) && <bdi>{formatTransferSize(bytes, total, formatLocale)}</bdi>}
    </span>
    {progress && <MediaProgress label={progress} value={bytes} total={total} />}
  </>;
}
