/** A thread of the XPath process: ends it when the server is gone, which a busy evaluation cannot notice */
import {workerData} from 'node:worker_threads';

const CHECK_INTERVAL_MS = 1000;

setInterval(() => {
  if (process.ppid !== workerData) {
    process.kill(process.pid, 'SIGKILL');
  }
}, CHECK_INTERVAL_MS);
