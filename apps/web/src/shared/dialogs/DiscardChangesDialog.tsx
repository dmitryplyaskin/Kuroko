import { Button, Group, Modal } from '@mantine/core';
import { useI18n } from '../i18n/i18n';
import classes from './DiscardChangesDialog.module.css';

export function DiscardChangesDialog({ opened, onClose, onDiscard }: {
  opened: boolean;
  onClose: () => void;
  onDiscard: () => void;
}) {
  const { t } = useI18n();
  return <Modal opened={opened} onClose={onClose} title={t('common.discardTitle')} size="32rem"
    closeButtonProps={{ 'aria-label': t('common.close') }}>
    <p>{t('common.discardBody')}</p>
    <Group grow preventGrowOverflow={false} align="stretch" gap="sm" mt="lg" className={classes.actions}>
      <Button type="button" variant="default" classNames={{ label: classes.label }} data-autofocus onClick={onClose}>{t('common.keepEditing')}</Button>
      <Button type="button" color="red" classNames={{ label: classes.label }} onClick={onDiscard}>{t('common.discardChanges')}</Button>
    </Group>
  </Modal>;
}
