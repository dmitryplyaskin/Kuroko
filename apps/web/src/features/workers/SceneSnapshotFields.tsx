import type { ChatSceneState } from '@kuroko/contracts/chat';
import type { JsonValue } from '@kuroko/contracts/llm';
import { useI18n } from '../../shared/i18n/i18n';
import classes from './SceneSnapshotFields.module.css';

export function SceneSnapshotFields({ state, compact }: { state: ChatSceneState; compact?: boolean }) {
  const { t } = useI18n();
  const unknown = t('workers.resultUnknown');
  function format(value: JsonValue) {
    if (value === null) return unknown;
    if (value === true) return t('workers.resultYes');
    if (value === false) return t('workers.resultNo');
    if (typeof value === 'object') return <pre>{JSON.stringify(value, null, 2)}</pre>;
    return String(value);
  }
  function renderFields(fields: [string, JsonValue][]) {
    return <dl className={classes.fields}>{fields.map(([key, value]) => <div key={key}>
      <dt><bdi>{key}</bdi></dt><dd>{format(value)}</dd>
    </div>)}</dl>;
  }

  if ('fields' in state) {
    const fields = Object.entries(state.fields);
    return <div className={classes.snapshot} data-compact={compact || undefined}>
      {fields.length ? renderFields(fields) : <p className={classes.empty}>{t('workers.resultEmptyFields')}</p>}
    </div>;
  }

  const tracked = Object.entries(state.tracked ?? {});
  return <div className={classes.snapshot} data-compact={compact || undefined}>
    <dl className={classes.fields}>
      <div><dt>{t('workers.resultLocation')}</dt><dd>{state.location || unknown}</dd></div>
      <div><dt>{t('workers.resultParticipants')}</dt><dd>{state.participants.join(', ') || unknown}</dd></div>
      <div><dt>{t('workers.resultSituation')}</dt><dd>{state.situation || unknown}</dd></div>
      <div><dt>{t('workers.resultThreads')}</dt><dd>{state.openThreads.length
        ? <ul>{state.openThreads.map((thread, index) => <li key={index}>{thread}</li>)}</ul> : t('workers.resultNoThreads')}</dd></div>
    </dl>
    {tracked.length > 0 && <div className={classes.tracked}>
      <h4>{t('workers.resultTracked')}</h4>
      {renderFields(tracked)}
    </div>}
  </div>;
}
