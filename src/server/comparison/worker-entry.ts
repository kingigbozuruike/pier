import { parentPort, workerData } from "node:worker_threads";
import { serialize } from "node:v8";
import { gzipSync } from "node:zlib";
import { compare, type ComparatorInput } from "./comparator";

const packed = Uint8Array.from(gzipSync(serialize(compare(workerData as ComparatorInput)), { level: 1 }));
parentPort!.postMessage(packed, [packed.buffer]);
