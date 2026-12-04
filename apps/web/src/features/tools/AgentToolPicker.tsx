import { ActionIcon, Checkbox, TextInput } from '@mantine/core';
import { agentToolIds, type AgentToolId } from '@kuroko/contracts/tools';
import { Search, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { groupTools, tools } from './catalog';
import pickerClasses from './AgentToolPicker.module.css';
import { ToolGroup, useToolGroupDisclosure } from './ToolGroup';

export function AgentToolPicker({ selected, disabled, issue, searchRef, onChange }: {
  selected: AgentToolId[];
  disabled: boolean;
  issue?: string;
  searchRef?: (input: HTMLInputElement | null) => void;
  onChange: (tools: AgentToolId[]) => void;
}) {
  const { t, locale, number } = useI18n();
  const [query, setQuery] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const selectedFilter = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const chosen = new Set(selected);
  const terms = query.trim().normalize('NFKC').toLocaleLowerCase(locale).split(/\s+/).filter(Boolean);
  const disclosure = useToolGroupDisclosure(terms.length > 0);
  const groups = groupTools(agentToolIds, (id, label) => {
    if (selectedOnly && !chosen.has(id)) return false;
    const tool = tools[id];
    const text = `${t(label)} ${t(tool.label)} ${id} ${t(tool.description)}`.normalize('NFKC').toLocaleLowerCase(locale);
    return terms.every((term) => text.includes(term));
  });
  const matches = groups.flatMap(({ items }) => items);

  function changeSearch(value: string) {
    setQuery(value);
    disclosure.resetSearch();
    if (list.current) list.current.scrollTop = 0;
  }

  function clearSearch() {
    changeSearch('');
    searchInput.current?.focus();
  }

  function toggle(id: AgentToolId, checked: boolean, input: HTMLInputElement) {
    onChange(checked ? [...selected, id] : selected.filter((tool) => tool !== id));
    if (selectedOnly && !checked && document.activeElement === input) {
      const index = groups.filter(({ id }) => disclosure.isExpanded(id)).flatMap(({ items }) => items).indexOf(id);
      requestAnimationFrame(() => {
        const inputs = [...(list.current?.querySelectorAll('input') ?? [])].filter((element) => !element.closest('[hidden]'));
        (inputs[index] ?? inputs[index - 1] ?? selectedFilter.current)?.focus();
      });
    }
  }

  return <fieldset className={pickerClasses['tools-agent-picker']} disabled={disabled} aria-label={t('agents.allowedTools')}>
    <div className={pickerClasses['tools-agent-filters']}>
      <TextInput type="search" value={query} aria-label={t('agents.searchTools')} placeholder={t('agents.searchTools')} disabled={disabled}
        ref={(input) => { searchInput.current = input; searchRef?.(input); }}
        leftSection={<Search size={16} strokeWidth={1.5} aria-hidden="true" />}
        rightSection={query && <ActionIcon type="button" variant="subtle" color="gray" aria-label={t('tools.clearSearch')} onClick={clearSearch}>
          <X size={16} strokeWidth={1.5} aria-hidden="true" />
        </ActionIcon>}
        onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault(); }}
        onChange={(event) => changeSearch(event.currentTarget.value)} />
      <Checkbox ref={selectedFilter} label={t('agents.selectedOnly')} checked={selectedOnly} color="var(--kr-accent)"
        onChange={(event) => { setSelectedOnly(event.currentTarget.checked); if (list.current) list.current.scrollTop = 0; }} />
    </div>
    <output className={pickerClasses['tools-agent-count']}>
      {t('agents.toolCount', { count: number.format(selected.length), total: number.format(agentToolIds.length) })}
      {terms.length > 0 && <span>{t('agents.toolMatches', { count: number.format(matches.length) })}</span>}
    </output>
    {issue && <p className={pickerClasses['tools-agent-picker-error']} role="alert">{issue}</p>}
    {groups.length ? <div ref={list} className={pickerClasses['tools-agent-results']}>
      {groups.map(({ id: group, label, items, allItems }) => {
        const title = t(label);
        const selectedCount = allItems.filter((id) => chosen.has(id)).length;
        return <ToolGroup key={group} className={pickerClasses['tools-agent-group']} heading="p" title={title}
          status={t('agents.toolCount', { count: number.format(selectedCount), total: number.format(allItems.length) })}
          expanded={disclosure.isExpanded(group)} onToggle={() => disclosure.toggle(group)}
          action={{ label: t('agents.clearToolGroup'), accessibleLabel: t('agents.clearNamedToolGroup', { name: title }),
            disabled: disabled || !selectedCount, run: () => {
              if (selectedOnly) selectedFilter.current?.focus();
              onChange(selected.filter((id) => !allItems.includes(id)));
            } }}>
          <ul>
            {items.map((id) => <li key={id}>
              <Checkbox name="tools" value={id} checked={chosen.has(id)} color="var(--kr-accent)"
                label={<span className={pickerClasses['tools-agent-name']}>{t(tools[id].label)}<code>{id}</code></span>}
                description={t(tools[id].description)} onChange={({ currentTarget }) => toggle(id, currentTarget.checked, currentTarget)} />
            </li>)}
          </ul>
        </ToolGroup>;
      })}
    </div> : <p className={pickerClasses['tools-agent-empty']}>{t(terms.length ? 'tools.noResults' : 'agents.noSelectedTools')}</p>}
  </fieldset>;
}
