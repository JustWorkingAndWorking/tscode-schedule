/*! // TSCode Schedule helper 构建标记。 */
import { runSchedulerCli } from "./cli";

declare const __SCHEDULER_VERSION__: string;

void runSchedulerCli(process.argv.slice(2), { version: __SCHEDULER_VERSION__ }).then((exitCode) => {
  process.exitCode = exitCode;
}).catch(() => {
  process.stderr.write("scheduler.bin：内部错误\n");
  process.exitCode = 1;
});
