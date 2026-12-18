// Tiny leveled logger. No deps.
const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50 };
const LEVEL_NAMES = Object.keys(LEVELS).reduce((o, k) => { o[LEVELS[k]] = k; return o; }, {});
const DEFAULT_LEVEL = LEVELS.info;

let currentLevel = DEFAULT_LEVEL;
let logFile = null;
let writeStream = null;

const fmtDate = () => {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

function writeToTargets(level, args) {
  const ts = fmtDate();
  const name = LEVEL_NAMES[level];
  const prefix = `[${ts}] [${name}]`;
  const msg = args.map(a => {
    if (a === null) return 'null';
    if (a === undefined) return 'undefined';
    if (typeof a === 'object') {
      try { return JSON.stringify(a, (k, v) => {
        if (k === 'token' || k === 'Token' || k === 'Authorization') return '[REDACTED]';
        return v;
      }); } catch { return String(a); }
    }
    return String(a);
  }).join(' ');
  const line = `${prefix} ${msg}\n`;
  process.stdout.write(line);
  if (writeStream) writeStream.write(line);
}

export const logger = {
  setLevel(level) {
    const v = LEVELS[level] ?? Number(level);
    if (Number.isFinite(v)) currentLevel = v;
  },
  setFile(path) {
    logFile = path;
    // lazy write stream creation
  },
  close() {
    return new Promise(resolve => {
      if (!writeStream) return resolve();
      writeStream.end(resolve);
    });
  }
};

for (const [name, val] of Object.entries(LEVELS)) {
  if (name === 'trace') continue; // trace is noisy, only available via debug level
  logger[name === 'info' ? 'info' : name] = (...args) => {
    if (val < currentLevel) return;
    if (logFile && !writeStream) {
      import('node:fs').then(({createWriteStream}) => {
        writeStream = createWriteStream(logFile, { flags: 'a' });
        writeToTargets(val, args);
      });
    } else {
      writeToTargets(val, args);
    }
  };
}
logger.debug = logger.info; // alias: debug not separate in this tiny logger

// expose LEVELS for outside configuration
logger.LEVELS = LEVELS;
