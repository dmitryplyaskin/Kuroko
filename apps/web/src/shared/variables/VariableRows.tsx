import { ActionIcon, Tooltip } from '@mantine/core';
import { LockKeyhole, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import classes from './VariableFields.module.css';

export function VariableRows({ children }: { children: ReactNode }) {
  return <ul className={classes.rows}>{children}</ul>;
}

export function VariableRow({ name, detail, locked, message, children, actions }: {
  name: string; detail: string; locked?: boolean; message?: string; children: ReactNode; actions?: ReactNode;
}) {
  return <li className={classes.row}>
    <div className={classes.identity}>
      <code dir="ltr" className={classes.name}>{name}</code>
      <span className={classes.detail}>{locked && <LockKeyhole size={14} aria-hidden="true" />}{detail}</span>
    </div>
    <div className={classes.current}>{children}</div>
    <div className={classes.actions}>{actions}</div>
    {message && <p className={classes.message}>{message}</p>}
  </li>;
}

export function VariableValue({ value, empty, json }: { value: string; empty: string; json?: boolean }) {
  return <span className={classes.value} data-empty={!value || undefined} data-json={json || undefined} dir={json ? 'ltr' : 'auto'}>
    {value || empty}
  </span>;
}

export function VariableAction({ id, label, icon: Icon, disabled, onClick }: {
  id?: string; label: string; icon: LucideIcon; disabled?: boolean; onClick: () => void;
}) {
  return <Tooltip label={label} events={{ hover: true, focus: true, touch: false }}>
    <ActionIcon id={id} type="button" size={36} variant="subtle" color="gray" disabled={disabled} aria-label={label} onClick={onClick}>
      <Icon size={16} aria-hidden="true" />
    </ActionIcon>
  </Tooltip>;
}
