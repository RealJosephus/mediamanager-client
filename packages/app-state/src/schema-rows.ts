import { isUiFieldVisible, type UiSchemaField } from '@mediamanager/plugin-sdk';

/** Remote controls need a scroll target between focusable form fields.
 * Filter first, then collect only adjacent, non-interactive status cards. */
export function schemaRows(fields: readonly UiSchemaField[], values: Readonly<Record<string, unknown>>, groupStatus: boolean) {
  const rows: (UiSchemaField | UiSchemaField[])[] = [];
  for (const field of fields) {
    if (!isUiFieldVisible(field, values)) continue;
    if (groupStatus && field.kind === 'status-card') {
      const previous = rows[rows.length - 1];
      if (Array.isArray(previous)) previous.push(field);
      else rows.push([field]);
    } else rows.push(field);
  }
  return rows;
}
