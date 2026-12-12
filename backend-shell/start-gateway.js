import { createServer } from 'node:http';
import { readGatewayConfig } from './config.js';
import { createGatewayHandler } from './gateway.js';

const { host, port, ...config } = readGatewayConfig(process.env);
createServer(createGatewayHandler(config)).listen(port, host);
