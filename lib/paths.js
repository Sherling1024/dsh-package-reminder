import { homedir } from 'node:os';
import { join } from 'node:path';

export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh');
}

export function stateDir() {
  return join(dshHome(), 'state');
}

export function defaultStateFile() {
  return join(stateDir(), 'package-reminder.json');
}

export function defaultNtfyStateFile() {
  return join(stateDir(), 'package-reminder-ntfy.json');
}
