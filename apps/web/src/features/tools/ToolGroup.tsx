import { Button } from '@mantine/core';
import { ChevronDown } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import classes from './ToolGroups.module.css';

export function useToolGroupDisclosure(searching: boolean) {
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [searchCollapsed, setSearchCollapsed] = useState<string[]>([]);

  return {
    isExpanded: (id: string) => !(searching ? searchCollapsed : collapsed).includes(id),
    toggle(id: string) {
      const update = searching ? setSearchCollapsed : setCollapsed;
      update((ids) => ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]);
    },
    resetSearch: () => setSearchCollapsed([]),
  };
}

export function ToolGroup({ className, heading: Heading = 'h2', title, status, expanded, onToggle, action, children }: {
  className?: string;
  heading?: 'h2' | 'p';
  title: string;
  status: string;
  expanded: boolean;
  onToggle: () => void;
  action: { label: string; accessibleLabel: string; disabled: boolean; run: () => void };
  children: ReactNode;
}) {
  const id = useId();
  const titleId = `${id}-title`;
  const statusId = `${id}-status`;
  const bodyId = `${id}-body`;

  return <section className={className} aria-labelledby={titleId} data-collapsed={!expanded || undefined}>
    <header className={classes.header}>
      <Heading className={classes.title}>
        <button type="button" className={classes.disclosure} aria-expanded={expanded} aria-controls={bodyId}
          aria-labelledby={titleId} aria-describedby={statusId} onClick={onToggle}>
          <ChevronDown size={16} aria-hidden="true" />
          <span className={classes.label}>
            <span id={titleId}>{title}</span>
            <span className={classes.status} id={statusId}>{status}</span>
          </span>
        </button>
      </Heading>
      <Button type="button" className={classes.action} variant="subtle" color="gray" size="compact-sm"
        aria-label={action.accessibleLabel} aria-disabled={action.disabled || undefined} data-disabled={action.disabled || undefined}
        onClick={() => { if (!action.disabled) action.run(); }}>
        {action.label}
      </Button>
    </header>
    <div id={bodyId} hidden={!expanded}>{children}</div>
  </section>;
}
