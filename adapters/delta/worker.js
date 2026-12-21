import { parentPort, workerData } from 'node:worker_threads';
import baseline from '../../scripts/security-baseline.js';
import scanner from '../../scripts/secret-scanner.js';

const { command, cwd } = workerData;
// Check only the proposed text. The full CLI hook also records commands on disk.
const decision = scanner.heuristicScanText(command).detected
  ? 'deny'
  : baseline.evaluateSecurityBaseline({ toolName: 'Bash', toolInput: { command }, cwd }).decision;
parentPort.postMessage(decision);
