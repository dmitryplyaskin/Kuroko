import { Alert, Button, Checkbox, Group, Stack, Text, Title } from '@mantine/core';
import { useUnit } from 'effector-react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import changelog from '../../../../../CHANGELOG.md?raw';
import { version } from '../../../../../package.json';
import { useI18n } from '../../shared/i18n/i18n';
import { $automaticUpdateChecks, $updateCheck, automaticUpdateChecksChanged, updateCheckRequested, updateNoticePreviewRequested } from './model';
import classes from './UpdatesSettings.module.css';

const markdownComponents: Components = {
  a: ({ href, children }) => href ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <>{children}</>,
  h1: ({ children }) => <h3>{children}</h3>,
  h2: ({ children }) => <h3>{children}</h3>,
};

function ReleaseNotes({ children }: { children: string }) {
  return <div className={classes.notes}>
    <Markdown components={markdownComponents} remarkPlugins={[remarkGfm]} skipHtml disallowedElements={['img']}
      urlTransform={(url) => url.startsWith('https://') ? url : undefined}>
      {children}
    </Markdown>
  </div>;
}

export default function UpdatesSettings() {
  const { t } = useI18n();
  const [check, automatic, requestCheck, changeAutomatic, previewNotice] = useUnit([
    $updateCheck, $automaticUpdateChecks, updateCheckRequested, automaticUpdateChecksChanged, updateNoticePreviewRequested,
  ]);
  const { result, error, pending } = check;
  const status = pending ? t('updates.checking')
    : result?.status === 'available' ? t('updates.available', { version: result.version })
    : result?.status === 'up_to_date' ? t('updates.upToDate')
    : result?.status === 'no_release' ? t('updates.noRelease') : undefined;

  return <Stack gap="lg">
    <div className={classes.panel}>
      <Group justify="space-between" align="center" gap="md">
        <div>
          <Text size="sm" c="dimmed">{t('updates.installed')}</Text>
          <Text fw={600} className={classes.version}>v{version}</Text>
        </div>
        <Button onClick={() => requestCheck()} loading={pending}>{t('updates.check')}</Button>
      </Group>
      <Text component="output" display="block" size="sm" mt={status ? 'md' : 0}>{status}</Text>
      {error && <Alert variant="light" color="red" mt="md" role="alert">{t(`error.${error}`)}</Alert>}
      <Group justify="space-between" align="center" gap="sm" mt="md">
        <Checkbox color="var(--kr-accent)" checked={automatic} onChange={({ currentTarget }) => changeAutomatic(currentTarget.checked)}
          label={t('updates.checkOnStartup')} />
        <Button display="none" variant="default" size="sm" onClick={() => previewNotice()}>{t('updates.previewNotice')}</Button>
      </Group>
    </div>
    {result?.status === 'available' && <section className={classes.panel} aria-labelledby="update-release-title">
      <Title id="update-release-title" order={2} size="h4">{t('updates.releaseNotes', { version: result.version })}</Title>
      {result.notes.trim() && <ReleaseNotes>{result.notes}</ReleaseNotes>}
      <Button component="a" href={result.url} target="_blank" rel="noreferrer" variant="default" mt="md">
        {t('updates.openRelease')}
      </Button>
    </section>}
    <section className={classes.panel} aria-labelledby="update-history-title">
      <Title id="update-history-title" order={2} size="h4">{t('updates.history')}</Title>
      <ReleaseNotes>{changelog.replace(/^# .+\r?\n/, '')}</ReleaseNotes>
    </section>
  </Stack>;
}
