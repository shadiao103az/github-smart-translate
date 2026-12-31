export class TranslateError extends Error {
  /**
   * @param {string} message user-readable Chinese message
   * @param {{code?: string, status?: number, retryable?: boolean, cause?: unknown}} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'TranslateError';
    this.code = options.code || 'TRANSLATION_FAILED';
    this.status = options.status || 0;
    this.retryable = options.retryable === true;
  }
}

export function toPublicError(error) {
  if (error instanceof TranslateError) {
    return {
      code: error.code,
      message: error.message,
      status: error.status || 0,
      retryable: error.retryable,
    };
  }
  return {
    code: 'UNKNOWN',
    message:
      error && typeof error.message === 'string' && error.message
        ? `翻译时发生错误：${error.message}`
        : '翻译时发生未知错误，请稍后重试。',
    status: 0,
    retryable: false,
  };
}
