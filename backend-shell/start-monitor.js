import { createServer } from 'node:http';
import { readMonitorConfig } from './config.js';
import { createMonitor, createMonitorHandler } from './monitor.js';

const { host, port, ...config } = readMonitorConfig(process.env);
const monitor = createMonitor(config);
const server = createServer(createMonitorHandler(monitor));
server.once('close', monitor.stop);
server.listen(port, host, monitor.start);
