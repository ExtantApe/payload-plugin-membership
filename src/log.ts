import type { Payload } from 'payload'

/**
 * The error's name for a log line, and nothing else of it. The name is host-controlled, so control
 * characters (C0, DEL and C1, which covers escape codes and line breaks) are dropped and what is left
 * is cut to 60 characters. Reading it can throw (a getter, a Proxy), so a failure gives "Error".
 */
export const nameOf = (err: unknown): string => {
  try {
    const name = err instanceof Error ? err.name : typeof err
    // eslint-disable-next-line no-control-regex
    const clean = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 60) : ''
    return clean || 'Error'
  } catch {
    return 'Error'
  }
}

/** Logs without ever throwing: a broken logger must not change an answer, or stop the work around the line. */
export const logSafely = (payload: Payload, level: 'error' | 'warn', ...args: unknown[]): void => {
  try {
    const logger = payload.logger
    ;(logger[level] as (...a: unknown[]) => void).call(logger, ...args)
  } catch {
    // Nothing more to do: the answer matters more than the line.
  }
}
