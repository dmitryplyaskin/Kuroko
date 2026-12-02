import { ApiError, errorCode, type ErrorCode } from '../http/api';
import { downloadFile } from './download';

type Collection = 'instructions' | 'personas' | 'agents' | 'tools';
export type ImportIssue = { label: string; code: ErrorCode; field?: string; warning?: true };
export type ImportReport = { imported: number; issues: ImportIssue[] };

export function fileRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, 'transfer_file_format');
  return value as Record<string, unknown>;
}

export async function readTransferFile(file: File, collection: Collection,
  alternate?: (document: Record<string, unknown>) => unknown[] | undefined): Promise<unknown[]> {
  const bytes = await file.arrayBuffer().catch(() => { throw new ApiError(0, 'realm_file_unreadable'); });
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ApiError(400, 'realm_file_invalid_json');
  }
  const record = fileRecord(document);
  const { format, version, items } = record;
  if (format === `kuroko.${collection}` && version === 1 && Array.isArray(items)) return items;
  const converted = format === undefined ? alternate?.(record) : undefined;
  if (converted) return converted;
  throw new ApiError(400, 'transfer_file_format');
}

export function downloadTransferFile(collection: Collection, items: readonly unknown[], name?: string) {
  const title = name && Array.from(name.trim().replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, '-')).slice(0, 96).join('').replace(/[. ]+$/, '');
  const body = JSON.stringify({ format: `kuroko.${collection}`, version: 1, items }, null, 2);
  downloadFile(new Blob([body, '\n'], { type: 'application/json;charset=utf-8' }), `kuroko-${collection}${title ? `-${title}` : ''}.json`);
}

export function transferItemLabel(value: unknown, index: number) {
  const name = (value as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name.trim() ? Array.from(name.trim()).slice(0, 120).join('') : `#${index + 1}`;
}

export async function importItems<T>(items: readonly T[], signal: AbortSignal, label: (item: T, index: number) => string,
  save: (item: T) => Promise<ErrorCode | void>): Promise<ImportReport> {
  const report: ImportReport = { imported: 0, issues: [] };
  for (const [index, item] of items.entries()) {
    signal.throwIfAborted();
    try {
      const warning = await save(item);
      report.imported++;
      if (warning) report.issues.push({ label: label(item, index), code: warning, warning: true });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) throw error;
      signal.throwIfAborted();
      report.issues.push({ label: label(item, index), code: errorCode(error), field: error instanceof ApiError ? error.field : undefined });
    }
  }
  return report;
}
