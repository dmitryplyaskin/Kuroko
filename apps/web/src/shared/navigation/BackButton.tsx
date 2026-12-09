import { ArrowLeft } from 'lucide-react';
import classes from './BackButton.module.css';

type BackButtonProps = { label: string } & (
  | { href: string; onClick?: never; disabled?: never }
  | { href?: never; onClick: () => void; disabled?: boolean }
);

export function BackButton(props: BackButtonProps) {
  const content = <>
    <ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />
    <span>{props.label}</span>
  </>;

  return props.href !== undefined
    ? <a className={classes.root} href={props.href}>{content}</a>
    : <button type="button" className={classes.root} disabled={props.disabled} onClick={props.onClick}>{content}</button>;
}
