import { useTranslation } from 'react-i18next';
import { i18n, message } from './index.ts';

export function useMessages() {
  useTranslation('common', { i18n, useSuspense: false });
  return message;
}
