import { Button, Tabs, VisuallyHidden } from '@mantine/core';
import { useClipboard } from '@mantine/hooks';
import { Copy } from 'lucide-react';
import { type ReactNode } from 'react';
import { useI18n, type MessageKey } from '../i18n/i18n';
import { guideExamples } from './guideExamples';
import type { TemplateScope } from './TemplateHelp';
import classes from './TemplateHelp.module.css';

type Reference = readonly [expression: string, description: MessageKey];

const tabs = ['intro', 'world', 'variables', 'syntax', 'check'] as const;
const variables: Reference[] = [
  ['vars.difficulty', 'templates.help.variables'],
  ['world().vars.difficulty, persona.vars.difficulty', 'templates.help.cardVars'],
  ['persona.id, persona.name, persona.description', 'templates.help.activePersona'],
  ['{{ user }}', 'templates.help.userAlias'],
];
const chatVariables: Reference[] = [
  ['chat.title', 'templates.help.chatTitle'],
  ['chat.gm_mode', 'templates.help.gmMode'],
];
const agentVariables: Reference[] = [['agent.name', 'templates.help.agent']];
const translationVariables: Reference[] = [
  ['translation.target_language', 'translation.templateTarget'],
  ['translation.direction', 'translation.templateDirection'],
];
const worldFields: Reference[] = [
  ['world()', 'templates.help.currentWorld'],
  ['world(id, startId, personaId)', 'templates.help.worldLookup'],
  ['w.id, w.title, w.base', 'templates.help.world'],
  ['w.description, w.author_notes', 'templates.help.metadata'],
  ['w.scenario, w.greeting, w.context', 'templates.help.sceneFields'],
  ['w.entries', 'templates.help.selectedEntries'],
  ['entry.id, entry.title, entry.content, entry.order', 'templates.help.entryFields'],
  ['entry.source, entry.sectionId, entry.sectionTitle', 'templates.help.entrySources'],
  ['w.characters, w.lorebook, w.sections', 'templates.help.records'],
  ['{{ char }}', 'templates.help.characterAlias'],
  ['w.starts', 'templates.help.starts'],
  ['w.player_persona', 'templates.help.playerPersona'],
];
const syntax: Reference[] = [
  ['{{ value }}', 'templates.syntax.output'],
  ['@ set / @ if / @ elif / @ else / @ endif', 'templates.syntax.condition'],
  ['@ for item in list / @ else / @ endfor', 'templates.syntax.loop'],
  ['loop.index, loop.first, loop.last', 'templates.syntax.loopState'],
  ['list[0], object.key, object["key"]', 'templates.syntax.access'],
  ['{# comment #}', 'templates.syntax.comment'],
  ['{% raw %}{{ example }}{% endraw %}', 'templates.syntax.raw'],
  ['{% if ready %}…{% endif %}', 'templates.syntax.blocks'],
];
const operators: Reference[] = [
  ['+  -  *  /  %  ~', 'templates.functions.math'],
  ['==  !=  >  >=  <  <=', 'templates.functions.compare'],
  ['and  or  not  in', 'templates.functions.logic'],
  ['true, false, none', 'templates.help.literals'],
  ['value is defined, value is none', 'templates.functions.tests'],
  ['clamp(value, min, max)', 'templates.help.clamp'],
  ['range(1, 4)', 'templates.functions.range'],
  ['@ macro label(name) / @ endmacro', 'templates.functions.macro'],
];
const filters: Reference[] = [
  ['value | default(0)', 'templates.functions.default'],
  ['value | trim | lower', 'templates.functions.text'],
  ['list | length, list | first', 'templates.functions.list'],
  ['list | map(attribute="title") | join(", ")', 'templates.functions.map'],
  ['list | selectattr("source", "equalto", "character")', 'templates.functions.selectattr'],
  ['list | sort(attribute="title")', 'templates.functions.sort'],
  ['value | tojson', 'templates.functions.tojson'],
];

export function TemplateGuide({ scope, field }: { scope: TemplateScope; field?: string }) {
  const { t } = useI18n();
  const examples = guideExamples(t);
  const worldField = scope === 'world' || scope === 'worldValue';
  const personaField = scope === 'persona' || scope === 'personaValue';
  const variableField = scope === 'worldValue' || scope === 'personaValue';
  const initialTab = scope === 'worldInstruction' || scope === 'world' ? 'world' : variableField ? 'variables' : 'intro';
  const context = worldField || personaField ? [...chatVariables, ...agentVariables] : scope === 'agent' ? agentVariables : chatVariables;
  const contextRows = scope === 'translation' ? [...context, ...translationVariables] : context;
  return <div className={classes.guide}>
    {field && <p className={classes.field}>{field}</p>}
    <Tabs defaultValue={initialTab} keepMounted={false}
      classNames={{ root: classes.tabs, list: classes.tabList, tab: classes.tab, panel: classes.panel }}>
      <Tabs.List aria-label={t('templates.guideTitle')}>
        {tabs.map((tab) => <Tabs.Tab key={tab} value={tab} data-autofocus={tab === initialTab || undefined}>
          {t('templates.tabs.' + tab as `templates.tabs.${typeof tab}`)}
        </Tabs.Tab>)}
      </Tabs.List>

      <Tabs.Panel value="intro" tabIndex={0}>
        <Section title="templates.sections.intro" description="templates.guide.intro">
          <Example title="templates.examples.greeting" source={examples.greeting} output={t('templates.examples.traveler')} />
        </Section>
        <Section title="templates.sections.where" description="templates.guide.where" />
        <Section title="templates.sections.context" description="templates.guide.quickContext">
          <Example title="templates.examples.context" source={examples.context} />
        </Section>
      </Tabs.Panel>

      <Tabs.Panel value="world" tabIndex={0}>
        <Section title="templates.sections.grouped" description="templates.guide.grouped">
          <Example title="templates.examples.grouped" source={examples.grouped} output={t('templates.examples.groupedResult')} />
          <p>{t('templates.guide.groupedCustomize')}</p>
          <Example title="templates.examples.summary" source={examples.characterSummary} />
        </Section>
        <Section title="templates.sections.worldFields" description="templates.guide.worldFields">
          <ReferenceList rows={worldFields} />
        </Section>
        <Section title="templates.sections.startLookup" description="templates.guide.startLookup">
          <Example title="templates.examples.firstStart" source={examples.firstStart} />
          <Example title="templates.examples.playerRole" source={examples.playerRole} />
        </Section>
        <Section title="templates.sections.contextMode" description="templates.guide.contextMode" />
      </Tabs.Panel>

      <Tabs.Panel value="variables" tabIndex={0}>
        <Section title="templates.sections.variables" description="templates.guide.variablePriority">
          <ReferenceList rows={variables} />
          <Example title="templates.examples.difficulty" source={examples.variables} />
          <p>{t('templates.help.jsonStrings')}</p>
          <Example title="templates.examples.json" source={'{"note":"{{ vars.note }}","size":3,"tags":["{{ vars.tag }}"]}'} />
        </Section>
        <Section title="templates.sections.execution" description={worldField || personaField ? 'templates.help.nestedScope'
          : scope === 'agent' ? 'templates.help.agentScope' : 'templates.help.boundWorld'}>
          <ReferenceList rows={contextRows} />
        </Section>
      </Tabs.Panel>

      <Tabs.Panel value="syntax" tabIndex={0}>
        <Section title="templates.sections.syntax" description="templates.help.syntax">
          <Example title="templates.syntax.example" source={examples.condition} output={t('templates.syntax.outputLabel') + ' 6'} />
          <ReferenceList rows={syntax} />
        </Section>
        <Section title="templates.sections.operators">
          <ReferenceList rows={operators} />
        </Section>
        <Section title="templates.sections.filters" description="templates.guide.filters">
          <Example title="templates.examples.filterChain" source={examples.filterChain} output="Ivo, Lina" />
          <ReferenceList rows={filters} />
        </Section>
      </Tabs.Panel>

      <Tabs.Panel value="check" tabIndex={0}>
        <Section title="templates.sections.preview" description="templates.guide.preview">
          <p>{t('templates.guide.previewStart')}</p>
        </Section>
        <Section title="templates.sections.log" description="templates.guide.log" />
        <Section title="templates.sections.errors">
          <ReferenceList rows={[
            ['@ if world(), @ if persona', 'templates.guide.checkContext'],
            ['vars.key | default("…")', 'templates.guide.checkMissing'],
            ['@ if w and w.starts', 'templates.guide.checkList'],
            ['vars.key, persona.vars.key, world().vars.key', 'templates.guide.checkCycle'],
          ]} />
        </Section>
      </Tabs.Panel>
    </Tabs>
  </div>;
}

function Section({ title, description, children }: { title: MessageKey; description?: MessageKey; children?: ReactNode }) {
  const { t } = useI18n();
  return <section className={classes.section}>
    <h3>{t(title)}</h3>
    {description && <p>{t(description)}</p>}
    {children}
  </section>;
}

function Example({ title, source, output }: { title: MessageKey; source: string; output?: string }) {
  const { t } = useI18n();
  const { copy, error, copied } = useClipboard();
  return <figure className={classes.example}>
    <figcaption className={classes.exampleHeader}>
      <strong>{t(title)}</strong>
      <Button type="button" variant="subtle" size="compact-sm" leftSection={<Copy size={14} aria-hidden="true" />}
        onClick={() => copy(source)} aria-label={t('templates.examples.copyNamed', { example: t(title) })}>
        {t(copied ? 'templates.examples.copied' : 'templates.examples.copy')}
      </Button>
      <VisuallyHidden component="output">{copied && t('templates.examples.copied')}</VisuallyHidden>
    </figcaption>
    <div className={classes.exampleContent} data-output={output !== undefined || undefined}>
      <pre dir="ltr"><code>{source}</code></pre>
      {output !== undefined && <div className={classes.result}>
        <p>{t('templates.syntax.result')}</p>
        <pre dir="ltr"><code>{output}</code></pre>
      </div>}
    </div>
    {error && <p className={classes.copyError} role="alert">{t('error.clipboard_write_failed')}</p>}
  </figure>;
}

function ReferenceList({ rows }: { rows: Reference[] }) {
  const { t } = useI18n();
  return <dl className={classes.reference}>
    {rows.map(([expression, description]) => <div key={expression}>
      <dt><code dir="ltr">{expression}</code></dt><dd>{t(description)}</dd>
    </div>)}
  </dl>;
}
