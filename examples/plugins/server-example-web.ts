import type { ActivateFrontendPlugin } from '@kuroko/plugin-sdk';

export const activate: ActivateFrontendPlugin = (host) => {
  function Settings() {
    const { createElement, useEffect, useState } = host.react;
    const ru = host.useLocale() === 'ru';
    const [enabled, setEnabled] = useState<boolean | null>(null);
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    const path = '/plugins/example.normalize/settings';
    useEffect(() => {
      let cancelled = false;
      void host.request(path).then((result) => {
        if (!cancelled) setEnabled((result as { enabled: boolean }).enabled);
      }, () => { if (!cancelled) setFailed(true); });
      return () => { cancelled = true; };
    }, []);
    return createElement(host.ui.Stack, null,
      createElement(host.ui.Switch, { label: ru ? 'Инструмент для модели' : 'Model tool', checked: enabled === true,
        disabled: enabled === null || busy, onChange(event) {
          const value = event.currentTarget.checked;
          setBusy(true);
          setFailed(false);
          void host.request(path, { method: 'PUT', body: { enabled: value } }).then(() => setEnabled(value), () => setFailed(true))
            .finally(() => setBusy(false));
        } }),
      failed ? createElement('p', { role: 'alert' }, ru ? 'Запрос не выполнен.' : 'Request failed.') : null);
  }
  return { settings: [{ id: 'settings', title: { ru: 'Пробелы', en: 'Spaces' }, View: Settings }],
    inputs: [{ id: 'spaces', mode: 'manual', label: { ru: 'Нормализовать пробелы', en: 'Normalize spaces' } }] };
};
