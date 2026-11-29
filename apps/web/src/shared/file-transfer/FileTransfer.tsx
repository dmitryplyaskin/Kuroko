import { Button, FileButton } from '@mantine/core';
import { Download, Upload } from 'lucide-react';
import { useRef } from 'react';
import type { ImportReport } from '../browser/transferFile';
import type { ErrorCode } from '../http/api';
import { useI18n } from '../i18n/i18n';
import classes from './FileTransfer.module.css';

export function FileTransferButtons({ onImport, onExport, pending, disabled, exportDisabled }: {
  onImport: (file: File) => void;
  onExport: () => void;
  pending?: 'import' | 'export';
  disabled?: boolean;
  exportDisabled?: boolean;
}) {
  const { t } = useI18n();
  const reset = useRef<() => void>(null);
  return <>
    <FileButton accept=".json,application/json" resetRef={reset} onChange={(file) => {
      if (!file) return;
      reset.current?.();
      onImport(file);
    }}>
      {(props) => <Button {...props} type="button" variant="default" disabled={disabled || Boolean(pending)} loading={pending === 'import'}
        leftSection={<Upload size={16} aria-hidden="true" />}>{t('transfer.import')}</Button>}
    </FileButton>
    <ExportJsonButton disabled={disabled || exportDisabled || Boolean(pending)} pending={pending === 'export'} onClick={onExport} />
  </>;
}

export function ExportJsonButton({ disabled, pending, onClick }: { disabled?: boolean; pending?: boolean; onClick: () => void }) {
  const { t } = useI18n();
  return <Button type="button" variant="default" disabled={disabled} loading={pending}
    leftSection={<Download size={16} aria-hidden="true" />} onClick={onClick}>{t('transfer.export')}</Button>;
}

export function ImportFeedback({ report, error, pending }: { report?: ImportReport; error?: ErrorCode; pending?: 'import' | 'export' }) {
  const { t, number } = useI18n();
  if (error) return <p className={classes.error} role="alert">{t(`error.${error}`)}</p>;
  return <div className={classes.feedback} hidden={!pending && !report}>
    <output>{pending ? t('common.loading') : report && t('transfer.imported', { count: number.format(report.imported) })}</output>
    {report && report.issues.length > 0 && <ul>
      {report.issues.map(({ label, code, warning, field }, index) => <li key={index} className={warning ? undefined : classes.error}>
        <strong dir="auto">{label}</strong>
        <span>{t(`error.${code}`)} {field && <code>{field}</code>}</span>
      </li>)}
    </ul>}
  </div>;
}
