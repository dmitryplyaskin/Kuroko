import { ActionIcon, Input, Modal, Textarea, Tooltip, type TextareaProps } from '@mantine/core';
import { Info } from 'lucide-react';
import { useId, useState, type Ref } from 'react';
import { useI18n } from '../i18n/i18n';
import { TextTokenCount } from '../token-counts/TextTokenCount';
import { TemplateGuide } from './TemplateGuide';
import classes from './TemplateHelp.module.css';

export type TemplateScope = 'chat' | 'agent' | 'worldInstruction' | 'world' | 'worldValue' | 'persona' | 'personaValue' | 'translation';

export function PromptTextarea({ scope, tokenTarget, ref, id, label, size, required, withAsterisk, ...props }:
  TextareaProps & { scope?: TemplateScope; tokenTarget?: 'subagent'; ref?: Ref<HTMLTextAreaElement> }) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const field = typeof label === 'string' ? label : props['aria-label'];
  return <div className={classes.textarea}>
    <div className={classes.heading}>
      {label && <Input.Label htmlFor={inputId} size={size} required={withAsterisk ?? required} style={{ marginBlockEnd: 0 }}>{label}</Input.Label>}
      {scope && <TemplateHelp scope={scope} field={field} />}
      {typeof props.value === 'string' && <TextTokenCount text={props.value} target={tokenTarget} htmlFor={inputId} />}
    </div>
    <Textarea {...props} id={inputId} size={size} required={required} ref={ref} />
  </div>;
}

function TemplateHelp({ scope, field }: { scope: TemplateScope; field?: string }) {
  const { t } = useI18n();
  const [opened, setOpened] = useState(false);
  const label = field ? t('templates.openGuideFor', { field }) : t('templates.guide');
  return <>
    <Tooltip label={t('templates.guideTitle')} events={{ hover: true, focus: true, touch: false }}>
      <ActionIcon type="button" variant="subtle" size={24} className={classes.trigger} aria-label={label}
        aria-haspopup="dialog" onClick={() => setOpened(true)}>
        <Info size={16} strokeWidth={1.5} aria-hidden="true" />
      </ActionIcon>
    </Tooltip>
    <TemplateGuideModal scope={scope} field={field} opened={opened} onClose={() => setOpened(false)} />
  </>;
}

export function TemplateGuideModal({ scope, field, opened, onClose, onExitTransitionEnd }: {
  scope: TemplateScope;
  field?: string;
  opened: boolean;
  onClose: () => void;
  onExitTransitionEnd?: () => void;
}) {
  const { t } = useI18n();
  return <Modal opened={opened} onClose={onClose} onExitTransitionEnd={onExitTransitionEnd} returnFocus={!onExitTransitionEnd}
    title={t('templates.guideTitle')} size="56rem" closeButtonProps={{ 'aria-label': t('common.close') }}
    classNames={{ content: classes.modal, header: classes.header, title: classes.title, body: classes.body }}>
    {opened && <TemplateGuide scope={scope} field={field} />}
  </Modal>;
}
