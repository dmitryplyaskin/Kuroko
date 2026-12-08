import { CloseButton, UnstyledButton, VisuallyHidden } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useUnit } from 'effector-react';
import { ChevronRight, CircleArrowUp } from 'lucide-react';
import { useEffect } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { notify } from '../../shared/notifications/notifications';
import { $updateNoticePreview, $updateNoticeVersion, updateNoticeClosed, updateNoticeIgnored, updateNoticePreviewClosed } from './model';
import { updatesRoute } from './module';
import classes from './UpdateNotice.module.css';

type RouteChange = (hash: string) => void;
const previewVersion = '0.0.0-test';

function UpdateNoticeContent({ version, preview, onRouteChange, inline, onDismiss }: {
  version: string; preview: boolean; onRouteChange: RouteChange; inline?: string; onDismiss?: () => void;
}) {
  const { t } = useI18n();
  const [closeUpdate, ignoreUpdate, closePreview] = useUnit([updateNoticeClosed, updateNoticeIgnored, updateNoticePreviewClosed]);
  const close = preview ? closePreview : closeUpdate;
  const ignore = preview ? closePreview : ignoreUpdate;

  return <div className={inline ? `${classes.notice} ${classes.inline} ${inline}` : classes.notice}>
    <span className={classes.icon} aria-hidden="true"><CircleArrowUp size={18} strokeWidth={1.75} /></span>
    <p className={classes.title}>{t('updates.available', { version })}</p>
    <CloseButton className={classes.close} iconSize={16} aria-label={t('updates.closeNotice')} onClick={(event) => {
      if (event.detail === 0) onDismiss?.();
      close();
    }} />
    <div className={classes.actions}>
      <a className={classes.link} href={updatesRoute} onClick={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        if (window.location.hash === updatesRoute) onRouteChange(updatesRoute);
        else window.location.hash = updatesRoute;
        close();
      }}>
        {t('updates.viewChanges')}
        <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />
      </a>
      <UnstyledButton className={classes.ignore} onClick={(event) => {
        if (event.detail === 0) onDismiss?.();
        ignore();
      }}>{t('updates.ignoreVersion')}</UnstyledButton>
    </div>
  </div>;
}

export function UpdateNotice({ onRouteChange, inline, onDismiss }: {
  onRouteChange: RouteChange; inline?: string; onDismiss?: () => void;
}) {
  const { t } = useI18n();
  const [updateVersion, preview] = useUnit([$updateNoticeVersion, $updateNoticePreview]);
  const version = preview ? previewVersion : updateVersion;

  useEffect(() => {
    if (!version || inline) return;
    const id = notify({
      id: 'kuroko-app-update', tone: 'info', message: 'updates.available', values: { version },
      autoClose: false, allowClose: false, priority: 1,
      renderNotification: () => <UpdateNoticeContent version={version} preview={preview} onRouteChange={onRouteChange} />,
    });
    return () => { notifications.hide(id); };
  }, [version, preview, onRouteChange, inline]);

  return inline ? <>
    <VisuallyHidden aria-live="polite">{version && t('updates.available', { version })}</VisuallyHidden>
    {version && <UpdateNoticeContent version={version} preview={preview} onRouteChange={onRouteChange} inline={inline} onDismiss={onDismiss} />}
  </> : null;
}
