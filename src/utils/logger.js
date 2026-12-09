import pino from 'pino';
import { config } from '../config.js';

export const logger = pino({
  level: config.logLevel,
  base: { service: 'statushd-studio' },
  timestamp: pino.stdTimeFunctions.isoTime,
});
