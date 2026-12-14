import { useMessages } from '@mediamanager/i18n/react';
import type { ComponentProps } from 'react';
import { Icon } from './icon';

/** Leave submission, composition and live results with the owning view. */
export function LibrarySearchFields({ label, submitDisabled, ...input }: ComponentProps<'input'> & {
  label?: string; submitDisabled?: boolean;
}) {
  const t = useMessages(), search = t('library:search');
  return <>
    <input {...input} type="search" enterKeyHint="search" aria-label={label ?? search} placeholder={label ?? search} />
    <button className="search-submit" type="submit" disabled={submitDisabled} aria-label={search} title={search}>
      <Icon name="search" size={18} />
    </button>
  </>;
}
