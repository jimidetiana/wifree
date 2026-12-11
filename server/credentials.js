import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

export const tokenPattern = /^[a-f0-9]{64}$/;

export function createPrivateFile(file, contents) {
  try {
    writeFileSync(file, contents, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

export function loadToken(file, label) {
  let token;
  try {
    token = readFileSync(file, 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    createPrivateFile(file, randomBytes(32).toString('hex'));
    token = readFileSync(file, 'utf8').trim();
  }
  if (!tokenPattern.test(token)) throw new Error(label + '令牌文件损坏。');
  return token;
}
