import { Button, Notification } from '@mantine/core';
import { notifications, type NotificationData } from '@mantine/notifications';
import { useUnit } from 'effector-react';
import { useEffect } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { notify } from '../../shared/notifications/notifications';
import { $updateNoticeVersion, updateNoticeClosed, updateNoticeIgnored } from './model';
import { updatesRoute } from './module';
import classes from './UpdateNotice.module.css';

type RouteChange = (hash: string) => void;

function UpdateNoticeContent({ notice, version, onRouteChange }: { notice: NotificationData; version: string; onRouteChange: RouteChange }) {
  const { t } = useI18n();
  const [close, ignore] = useUnit([updateNoticeClosed, updateNoticeIgnored]);

  return <Notification className={classes.notice} classNames={notice.classNames} color={notice.color} icon={notice.icon}
    withBorder withCloseButton onClose={() => close()}
    closeButtonProps={{ 'aria-label': t('updates.closeNotice') }}>
    <a className={classes.link} href={updatesRoute} onClick={(event) => {
      if (window.location.hash === updatesRoute && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        onRouteChange(updatesRoute);
      }
    }}>{t('updates.available', { version })}</a>
    <Button className={classes.ignore} classNames={{ label: classes.ignoreLabel }} variant="subtle" size="xs" color="var(--kr-accent)"
      onClick={() => ignore()}>{t('updates.ignoreVersion')}</Button>
  </Notification>;
}

export function UpdateNotice({ onRouteChange }: { onRouteChange: RouteChange }) {
  const version = useUnit($updateNoticeVersion);

  useEffect(() => {
    if (!version) return;
    const id = notify({
      id: 'kuroko-app-update', tone: 'info', message: 'updates.available', values: { version },
      autoClose: false, allowClose: false, priority: 1,
      renderNotification: (notice) => <UpdateNoticeContent notice={notice} version={version} onRouteChange={onRouteChange} />,
    });
    return () => { notifications.hide(id); };
  }, [version, onRouteChange]);

  return null;
}
