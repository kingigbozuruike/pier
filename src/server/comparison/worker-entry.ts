import { parentPort, workerData } from "node:worker_threads";
import { compare, type ComparatorInput } from "./comparator";

parentPort!.postMessage(compare(workerData as ComparatorInput));
