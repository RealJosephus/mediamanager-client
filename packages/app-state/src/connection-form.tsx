import type { MessageKey } from '@mediamanager/i18n';
import { defaultValuesForSchema, pluginInputValues, type SourcePluginFieldValues, type UiFieldValue, type UiSchemaDocument } from '@mediamanager/plugin-sdk';
import { useCallback, useEffect, useRef, useState } from 'react';
import { schemaFieldError } from './schema-fields.tsx';
import { externalLinkImage } from './device-qr.ts';
import type { ConnectionFlowHost, ConnectionFlowRequest, ConnectionStep } from './connection-flows.ts';

export type { ConnectionFlowHost, ConnectionFlowRequest } from './connection-flows.ts';
interface Operation {
  host: ConnectionFlowHost;
  id: string;
  busy: boolean;
  step?: ConnectionStep;
}
interface Form {
  busy: boolean;
  page?: ConnectionStep;
  externalImage?: Uint8Array;
  error?: MessageKey;
  values: SourcePluginFieldValues;
  issue?: { id: string; message: string };
}

export function withoutSecrets(schema: UiSchemaDocument | undefined, values: SourcePluginFieldValues) {
  const clean = { ...values };
  for (const section of schema?.sections ?? []) {
    for (const field of section.fields) if (field.kind === 'secret') delete clean[field.id];
  }
  return Object.fromEntries(Object.entries(clean).filter((entry): entry is [string, UiFieldValue] => entry[1] !== undefined));
}

function failure(reason: unknown, submitted: boolean): MessageKey {
  const code = reason instanceof Error ? reason.message : '';
  if (code === 'address') return 'library:addressError';
  if (code === 'forbidden' || code === 'unauthorized') return 'library:forbidden';
  if (code === 'configuration-changed') return 'library:connectionChanged';
  if (code === 'invalid-setting') return 'library:formError';
  if (submitted) return 'library:connectionUnconfirmed';
  return code === 'response' ? 'library:responseError' : 'library:requestError';
}

export function useConnectionForm() {
  const operation = useRef<Operation | undefined>(undefined);
  const [form, show] = useState<Form>();
  const retire = useCallback(() => {
    const current = operation.current;
    operation.current = undefined;
    if (current) void current.host.cancelConnectionFlow(current.id).catch(() => {});
  }, []);
  const cancel = useCallback(() => { retire(); show(undefined); }, [retire]);
  const clearSecrets = useCallback(() => {
    show(value => value && { ...value, values: withoutSecrets(value.page?.schema, value.values) });
  }, []);
  useEffect(() => retire, [retire]);

  const advance = useCallback(async (owner: Operation, run: () => Promise<ConnectionStep>, refresh = false) => {
    owner.busy = true;
    if (!refresh) {
      // Keep the current form in place while the server replies. Credentials
      // leave view immediately, including passwords that were revealed.
      const step = owner.step;
      show(previous => step && previous?.page === step
        ? { busy: true, page: step, values: withoutSecrets(step.schema, previous.values) }
        : { busy: true, values: {} });
    }
    try {
      const page = await run();
      if (operation.current !== owner) return;
      owner.busy = false;
      owner.step = page;
      if (!page.submitLabel) operation.current = undefined;
      if (page.returnToSignIn) { show(undefined); return; }
      const externalImage = page.externalUrl ? externalLinkImage(page.externalUrl) : undefined;
      show({ busy: false, page, externalImage, values: defaultValuesForSchema(page.schema) });
    } catch (reason) {
      if (operation.current !== owner) return;
      retire();
      show({ busy: false, error: failure(reason, !!owner.step && !owner.step.pollIntervalMs), values: {} });
    }
  }, [retire]);

  useEffect(() => {
    const owner = operation.current, page = form?.page;
    if (!owner || !page?.pollIntervalMs || owner.step !== page) return;
    const timer = setTimeout(() => {
      if (operation.current !== owner || owner.busy || owner.step !== page) return;
      void advance(owner, () => owner.host.submitConnectionFlow(owner.id, page.revision, {}), true);
    }, page.pollIntervalMs);
    return () => clearTimeout(timer);
  }, [advance, form?.page]);

  const selection = form?.page?.choiceButtons ? form.page.schema?.sections[0]?.fields[0] : undefined;
  const choices = selection?.options?.flatMap((option, index) => option.value === form?.page?.backChoice ? []
    : [{ label: option.label, hint: form?.page?.choiceHints?.[index], values: { [selection.id]: option.value } }]);
  const schema = form?.page?.schema;
  const action = form?.page?.formButtons ? schema?.sections[0]?.fields[0] : undefined;
  const secondary = action?.options?.[1] ?? selection?.options?.find(option => option.value === form?.page?.backChoice);
  const source = action ?? selection;
  const back = source && secondary ? { label: secondary.label, values: { [source.id]: secondary.value } } : undefined;
  const inputs = action && schema ? { ...schema, sections: schema.sections.map(section => ({
    ...section, fields: section.fields.slice(1).map(field => ({ ...field, visibleWhen: undefined })),
  })) } : schema;
  const page = form?.page, first = page?.blocks?.[0];
  // Keep other identities (for example a proposed destination) in the body.
  const selected = first?.kind === 'identity' && first.text === page?.address;
  const identity = page && { text: page.address, label: selected ? first.label : undefined };
  const blocks = selected ? page?.blocks?.slice(1) : page?.blocks;
  return {
    choices, inputs, back, identity, blocks, active: !!form, form, cancel, clearSecrets,
    begin(host: ConnectionFlowHost, input: ConnectionFlowRequest) {
      if (operation.current) return;
      const owner = operation.current = { host, id: input.id, busy: true };
      void advance(owner, () => host.beginConnectionFlow(input));
    },
    change(id: string, value: UiFieldValue) {
      show(previous => previous?.page && !previous.busy
        ? { ...previous, issue: undefined, values: { ...previous.values, [id]: value } } : previous);
    },
    submit(values = form?.values) {
      const owner = operation.current;
      const page = form?.page;
      if (!owner || owner.busy || !page?.submitLabel || owner.step !== page || !values) return;
      const problem = schemaFieldError(page.schema, values);
      if (problem) {
        show({ busy: false, page, values, issue: { id: problem.field.id, message: problem.message } });
        return;
      }
      const fields = pluginInputValues(page.schema, values);
      void advance(owner, () => owner.host.submitConnectionFlow(owner.id, page.revision, fields));
    },
  };
}

export type ConnectionForm = ReturnType<typeof useConnectionForm>;

/** Navigation submits only the plugin's back choice, never the editable draft. */
export function leaveConnectionStep(flow: ConnectionForm) {
  if (flow.back && !flow.form?.busy) flow.submit(flow.back.values);
  else flow.cancel();
}
