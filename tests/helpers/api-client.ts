export interface ApiResponse<T> {
  status: number;
  headers: Headers;
  body: T | undefined;
  elapsedMs: number;
}

export class ApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 5_000,
  ) {}

  async request<T>(
    path: string,
    options: {
      method?: string;
      token?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ): Promise<ApiResponse<T>> {
    const started = performance.now();
    const response = await fetch(new URL(path, `${this.baseUrl}/`), {
      method: options.method ?? "GET",
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        ...(options.body === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...options.headers,
      },
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
    });
    const elapsedMs = performance.now() - started;
    if (response.status === 204) {
      return {
        status: response.status,
        headers: response.headers,
        body: undefined,
        elapsedMs,
      };
    }
    const contentType = response.headers.get("content-type") ?? "";
    const body = contentType.includes("json")
      ? ((await response.json()) as T)
      : (undefined as T | undefined);
    return {
      status: response.status,
      headers: response.headers,
      body,
      elapsedMs,
    };
  }
}
