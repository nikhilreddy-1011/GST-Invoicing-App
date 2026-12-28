/** One JSON object per line, readable by people and by log tools. */
function write(level, message, details = {}) {
  const entry = { time: new Date().toISOString(), level, message, ...details };
  const stream = level === 'error' ? process.stderr : process.stdout;
  stream.write(`${JSON.stringify(entry)}\n`);
}

export const logger = {
  info: (message, details) => write('info', message, details),
  warn: (message, details) => write('warn', message, details),
  error: (message, details) => write('error', message, details),
};

export const silentLogger = { info() {}, warn() {}, error() {} };
