import { Button } from '@mantine/core';
import { LocalizedText } from '../shared/i18n/LocalizedText';
import { useI18n } from '../shared/i18n/i18n';
import { Suspense, useEffect, useState } from 'react';
import type { RegisteredScreen, RegisteredTab } from './registry';
import { reloadSettingsTab } from './settingsNavigation';
import { ViewErrorBoundary } from './ViewErrorBoundary';

function ViewReady({ onReady }: { onReady: () => void }) {
  useEffect(onReady, [onReady]);
  return null;
}

export function ModuleView({ entry, onReady }: {
  entry: RegisteredScreen | RegisteredTab;
  onReady?: () => void;
}) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const { View, loadingLabel = 'common.loading' } = entry;
  function retry() {
    entry.resetFailedLoad();
    setAttempt((value) => value + 1);
  }

  function reload() {
    if (entry.kind === 'settings.tab') reloadSettingsTab(entry.key);
    else window.location.reload();
  }

  return (
    <ViewErrorBoundary key={`${entry.id}:${attempt}`} fallback={<div className="module-view-status">
      <p role="alert"><LocalizedText id="error.module_load_failed" /></p>
      <Button variant="default" mt="xs" onClick={attempt ? reload : retry}>
        {t(attempt ? 'common.reloadPage' : 'common.retryLoad')}
      </Button>
    </div>}>
      <Suspense fallback={<output className="module-view-status">{t(loadingLabel)}</output>}>
        <View />
        {onReady && <ViewReady onReady={onReady} />}
      </Suspense>
    </ViewErrorBoundary>
  );
}
