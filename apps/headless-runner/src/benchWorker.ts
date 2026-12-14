import { parentPort, workerData } from 'node:worker_threads';
import {
  runHeadlessMatch,
  type HeadlessMatchOptions,
  type HeadlessMatchSummary,
} from './runMatch.js';

export interface BenchWorkerData {
  workerId: number;
}

export type BenchParentMessage = {
  type: 'start';
  options: HeadlessMatchOptions;
};

export type BenchWorkerMessage =
  | { type: 'ready'; workerId: number }
  | { type: 'done'; workerId: number; summary: HeadlessMatchSummary }
  | { type: 'error'; workerId: number; message: string };

if (!parentPort) {
  throw new Error('benchWorker must be executed inside a Node worker_threads Worker.');
}

const data = (workerData ?? { workerId: 0 }) as BenchWorkerData;

parentPort.on('message', (msg: BenchParentMessage) => {
  if (msg.type !== 'start') return;
  try {
    const summary = runHeadlessMatch(msg.options);
    const doneMsg: BenchWorkerMessage = {
      type: 'done',
      workerId: data.workerId,
      summary,
    };
    parentPort!.postMessage(doneMsg);
  } catch (err) {
    const errMsg: BenchWorkerMessage = {
      type: 'error',
      workerId: data.workerId,
      message: err instanceof Error ? err.stack ?? err.message : String(err),
    };
    parentPort!.postMessage(errMsg);
  }
});

// Signal parent that worker thread & ESM modules are loaded and ready for synchronized start
const readyMsg: BenchWorkerMessage = {
  type: 'ready',
  workerId: data.workerId,
};
parentPort.postMessage(readyMsg);
