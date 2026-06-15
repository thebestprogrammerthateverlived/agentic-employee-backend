import { ConsoleLogger, type LogLevel } from '@nestjs/common';

/**
 * Cloud Logging / Cloud Run reads structured JSON on stdout — fields like
 * `severity`, `message`, and `timestamp` get hoisted into the log entry
 * (instead of being buried in `textPayload`), which makes severity-based
 * alerting and trace correlation work without any extra log-router config.
 *
 * Doc: https://cloud.google.com/run/docs/logging#using-structured-json
 *
 * This is intentionally tiny — ~30 lines of real logic, no winston/pino
 * dependency. The Nest default logger stays in place for dev; this is only
 * wired in via main.ts when NODE_ENV === 'production'.
 *
 * Maps Nest log levels to Google severities:
 *   verbose -> DEBUG
 *   debug   -> DEBUG
 *   log     -> INFO
 *   warn    -> WARNING
 *   error   -> ERROR
 *   fatal   -> CRITICAL
 */
const SEVERITY_BY_LEVEL: Record<LogLevel, string> = {
  verbose: 'DEBUG',
  debug: 'DEBUG',
  log: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
  fatal: 'CRITICAL',
};

export class JsonLogger extends ConsoleLogger {
  /**
   * Stack traces arrive via a separate `printStackTrace` call after the
   * message itself. We buffer the most recent stack and fold it into the next
   * JSON record so Logs Explorer / Error Reporting see one structured entry
   * instead of two (a message line + a raw text stack).
   */
  private pendingStack?: string;

  protected formatPid(): string {
    return '';
  }

  /**
   * Override Nest's pretty-printer. One JSON line per log call, to stdout
   * (stderr for errors). Cloud Logging treats stdout and stderr the same for
   * parsing — `severity` is what drives the alert/filter UI.
   */
  protected printMessages(
    messages: unknown[],
    context = '',
    level: LogLevel = 'log',
    writeStreamType: 'stdout' | 'stderr' = 'stdout',
  ): void {
    const severity = SEVERITY_BY_LEVEL[level] ?? 'DEFAULT';
    const timestamp = new Date().toISOString();
    const stream = writeStreamType === 'stderr' ? process.stderr : process.stdout;

    for (const message of messages) {
      const entry: Record<string, unknown> = {
        severity,
        timestamp,
        context: context || 'App',
      };

      if (message instanceof Error) {
        entry.message = message.message;
        // GCP Error Reporting picks up the full stack in `stack_trace`.
        entry.stack_trace = message.stack;
      } else if (typeof message === 'string') {
        entry.message = message;
      } else {
        // Plain objects/numbers — preserve structure but always set a string
        // `message` so Logs Explorer renders something useful in the summary.
        try {
          entry.message = JSON.stringify(message);
          entry.payload = message;
        } catch {
          entry.message = String(message);
        }
      }

      // Fold the buffered stack (from the preceding error call) into this entry.
      if (this.pendingStack && entry.stack_trace === undefined) {
        entry.stack_trace = this.pendingStack;
      }
      this.pendingStack = undefined;

      try {
        stream.write(`${JSON.stringify(entry)}\n`);
      } catch {
        // Last-resort fallback: if anything in the object trips JSON.stringify
        // (circular refs, BigInt, etc.) drop a plain text line so the log
        // pipeline never silently swallows the event.
        stream.write(
          `{"severity":"${severity}","timestamp":"${timestamp}","context":"${
            context || 'App'
          }","message":"<unserializable log payload>"}\n`,
        );
      }
    }
  }

  /**
   * Nest's ConsoleLogger.error() calls printMessages() then printStackTrace().
   * We capture the stack here so it lands inside the JSON record from the
   * previous call (see pendingStack folding above). The default impl writes
   * the raw stack to stderr as plain text, which would split one log event
   * across two records in Cloud Logging.
   */
  protected printStackTrace(stack: string): void {
    if (!stack) {
      return;
    }
    // printMessages has already run for this error call, so emit the stack
    // as its own structured record rather than as text.
    const entry = {
      severity: 'ERROR',
      timestamp: new Date().toISOString(),
      context: 'App',
      message: 'stack_trace',
      stack_trace: stack,
    };
    try {
      process.stderr.write(`${JSON.stringify(entry)}\n`);
    } catch {
      process.stderr.write(stack + '\n');
    }
  }
}
