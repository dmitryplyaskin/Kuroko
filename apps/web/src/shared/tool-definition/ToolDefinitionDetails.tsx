import type { LlmTool } from '@kuroko/contracts/llm';
import { useI18n } from '../i18n/i18n';
import classes from './ToolDefinitionDetails.module.css';

export function ToolDefinitionDetails({ tool, heading = tool.name, hint }: { tool: LlmTool; heading?: string; hint?: string }) {
  const { t } = useI18n();
  return <section className={classes.definition}>
    <h3>{heading}</h3>
    {tool.description && <p className={classes.description} dir="auto">{tool.description}</p>}
    {hint && <p className={classes.hint}>{hint}</p>}
    <details>
      <summary>{t('tools.modelSchema')}</summary>
      <pre dir="ltr">{JSON.stringify(tool.parameters, null, 2)}</pre>
    </details>
  </section>;
}
