import { TranslateError } from './errors.mjs';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * fetch with a hard timeout. Network failures and timeouts become
 * TranslateError instances with retryable=true.
 */
export async function fetchWithTimeout(fetchImpl, url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error instanceof TranslateError) throw error;
    const aborted = error && (error.name === 'AbortError' || controller.signal.aborted);
    if (aborted) {
      throw new TranslateError('翻译服务响应超时，请稍后重试。', {
        code: 'TIMEOUT',
        retryable: true,
        cause: error,
      });
    }
    throw new TranslateError('无法连接翻译服务，请检查网络后重试。', {
      code: 'NETWORK',
      retryable: true,
      cause: error,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function withRetry(task, options = {}) {
  const attempts = Math.max(1, options.attempts || 2);
  const baseDelayMs = options.baseDelayMs ?? 450;
  const wait = options.wait || sleep;
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await task(attempt);
    } catch (error) {
      lastError = error;
      const retryable = error instanceof TranslateError && error.retryable;
      if (!retryable || attempt >= attempts - 1) throw error;
      if (baseDelayMs > 0) await wait(baseDelayMs * 2 ** attempt);
    }
  }
  throw lastError;
}

export async function readJsonResponse(response, errorMessage) {
  try {
    return await response.json();
  } catch (error) {
    throw new TranslateError(errorMessage, {
      code: 'BAD_RESPONSE',
      status: response.status || 0,
      retryable: false,
      cause: error,
    });
  }
}
