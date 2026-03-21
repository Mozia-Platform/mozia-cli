import { loadConfig } from './config.js';

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public errors?: Record<string, string[]>,
    public body?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function apiRequest<T>(
  path: string,
  options: { method?: string; body?: unknown; noAuth?: boolean } = {},
): Promise<T> {
  const config = loadConfig();
  const url = `${config.serverURL.replace(/\/$/, '')}/api${path}`;

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };

  if (!options.noAuth && config.token) {
    headers['Authorization'] = `Bearer ${config.token}`;
  }

  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    const message = (body as { message?: string }).message ?? `Request failed: ${res.status}`;
    const code = (body as { code?: string }).code;
    const errors = (body as { errors?: Record<string, string[]> }).errors;
    throw new ApiError(message, res.status, code, errors, body);
  }

  return body as T;
}
