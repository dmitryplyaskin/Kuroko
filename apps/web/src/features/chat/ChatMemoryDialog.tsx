import type { ChatMemoryEvidence } from '@kuroko/contracts/chatMemory';
import { Alert, Button, Checkbox, Group, Loader, Modal, ScrollArea, Stack, Tabs, Text } from '@mantine/core';
import { useUnit } from 'effector-react';
import { useEffect, useRef } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import {
  $chatMemoryPanel, $chatMemoryRequest, $chatMemoryVisible, chatMemoryApplyRequested, chatMemoryClosed,
  chatMemoryProposalToggled, chatMemoryRefreshRequested, chatMemoryReviewRequested,
} from './chatMemoryModel';
import { $chatLocked } from './model';
import classes from './ChatMemoryDialog.module.css';

function Sources({ evidence, jump }: { evidence: ChatMemoryEvidence[]; jump?: (id: number) => void }) {
  const { t } = useI18n();
  return <details className={classes.sources}>
    <summary>{t('chatMemory.sources')}</summary>
    {evidence.map(({ messageId, quote }) => <div className={classes.source} key={`${messageId}:${quote}`}>
      {jump ? <Button variant="subtle" size="compact-sm" onClick={() => jump(messageId)}>{t('chatMemory.goToMessage', { id: messageId })}</Button>
        : <Text size="xs" c="dimmed">{t('chatMemory.message', { id: messageId })}</Text>}
      <blockquote dir="auto">{quote}</blockquote>
    </div>)}
  </details>;
}

export function ChatMemoryDialog({ onOpenSource }: { onOpenSource: (id: number) => void }) {
  const { t } = useI18n();
  const { opened, panel, request, locked, close, refresh, run, toggle, apply } = useUnit({
    opened: $chatMemoryVisible, panel: $chatMemoryPanel, request: $chatMemoryRequest, locked: $chatLocked,
    close: chatMemoryClosed, refresh: chatMemoryRefreshRequested, run: chatMemoryReviewRequested,
    toggle: chatMemoryProposalToggled, apply: chatMemoryApplyRequested,
  });
  const nextSource = useRef<number>(null);
  const review = panel.data?.review;
  const working = review?.phase === 'queued' || review?.phase === 'running';
  const busy = request !== null;
  const proposals = review?.proposals ?? [];
  const facts = panel.data?.facts ?? [];

  useEffect(() => {
    if (!opened) return;
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [opened, refresh]);

  useEffect(() => {
    if (!opened || !working) return;
    const timer = window.setInterval(() => { if (!document.hidden) refresh(); }, 1500);
    return () => window.clearInterval(timer);
  }, [opened, refresh, working]);

  function jump(id: number) {
    nextSource.current = id;
    close();
  }

  return <Modal opened={opened} onClose={close} onExitTransitionEnd={() => {
    if (nextSource.current !== null) onOpenSource(nextSource.current);
    nextSource.current = null;
  }} title={t('chatMemory.title')} size={600} centered scrollAreaComponent={ScrollArea.Autosize}
    closeButtonProps={{ 'aria-label': t('common.close') }}>
    <Stack gap="md" className={classes.content}>
      {busy && !panel.data && <Group component="output" gap="xs"><Loader size="xs" /><Text size="sm">{t('common.loading')}</Text></Group>}
      {panel.error && <Alert color="red" role="alert">
        <Stack gap="xs" align="flex-start"><span>{t(`error.${panel.error}`)}</span>
          <Button size="compact-sm" variant="default" disabled={busy} onClick={refresh}>{t('common.retryLoad')}</Button>
        </Stack>
      </Alert>}
      {panel.data && <Tabs defaultValue="review" keepMounted={false} classNames={{ tab: classes.tab }}>
        <Tabs.List aria-label={t('chatMemory.title')}>
          <Tabs.Tab value="review">{t('chatMemory.reviewTab')}</Tabs.Tab>
          <Tabs.Tab value="saved">{t('chatMemory.savedTab')}</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="review" pt="md">
          <Stack gap="md">
            {!review && <Text size="sm">{t('chatMemory.intro')}</Text>}
            {working && <Group component="output" gap="xs"><Loader size="xs" />
              <Text size="sm">{t(review.phase === 'queued' ? 'chatMemory.queued' : 'chatMemory.running')}</Text>
            </Group>}
            {review?.phase === 'stale' && <Alert><Text component="output" size="sm">{t('chatMemory.staleReview')}</Text></Alert>}
            {review?.phase === 'failed' && <Alert color="red" role="alert">
              {review.error ? t(`error.${review.error}`) : t('chatMemory.failed')}
            </Alert>}
            {review?.phase === 'ready' && !proposals.length &&
              <Text component="output" size="sm">{t(review.applied ? 'chatMemory.appliedAll' : 'chatMemory.noChanges')}</Text>}
            {review?.phase === 'ready' && proposals.map(({ id, op, text, evidence, targets }) => <article className={classes.item} key={id}>
              <Checkbox label={t(`chatMemory.op.${op}`)} checked={panel.selected.includes(id)} disabled={locked || busy} onChange={() => toggle(id)} />
              {targets.map((target) => {
                const previous = facts.find((fact) => fact.id === target);
                return previous && <Text size="xs" key={target} c="dimmed" dir="auto">{previous.text}</Text>;
              })}
              <Text size="sm" dir="auto">{text}</Text>
              <Sources evidence={evidence} jump={jump} />
            </article>)}
            <Group gap="xs" justify="flex-end">
              {!working && <Button variant={proposals.length ? 'default' : 'filled'} disabled={locked || busy} loading={request === 'review'} onClick={run}>
                {t(review ? 'chatMemory.runAgain' : 'chatMemory.run')}
              </Button>}
              {Boolean(proposals.length) && <Button disabled={locked || busy || !panel.selected.length || panel.error === 'chat_memory_conflict'}
                loading={request === 'apply'} onClick={apply}>{t('chatMemory.apply')}</Button>}
            </Group>
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="saved" pt="md">
          <Stack gap="sm">
            {facts.length ? facts.map(({ id, text, evidence, state }) => <article className={classes.item} key={id}>
              <Text size="sm" dir="auto">{text}</Text>
              <Text size="xs" c="dimmed">{t(`chatMemory.state.${state}`)}</Text>
              <Sources evidence={evidence} jump={state === 'active' || state === 'conflict' ? jump : undefined} />
            </article>) : <Text size="sm" c="dimmed">{t('chatMemory.empty')}</Text>}
          </Stack>
        </Tabs.Panel>
      </Tabs>}
    </Stack>
  </Modal>;
}
