export class WorldSearchHttpError extends Error {
  constructor(service: string, readonly status: number) {
    super(`${service} HTTP ${status}`);
  }
}

export async function serviceJson(service: string, url: URL, method: string, headers: Record<string, string>, signal: AbortSignal, body?: object) {
  const response = await fetch(url, {
    method, redirect: 'error', headers: { ...headers, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new WorldSearchHttpError(service, response.status);
  }
  return response.json() as Promise<unknown>;
}

export function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function isVector(value: unknown, dimensions: number): value is number[] {
  return Array.isArray(value) && value.length === dimensions && value.every(Number.isFinite) && value.some((element) => element !== 0);
}
