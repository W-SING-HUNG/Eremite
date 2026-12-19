import { provisionCloudRoot, initializeCloudRoot, checkCloudRoot, migrateCloudRoot, recoverCloudRoot } from "../cloud/runtime/data.mjs";

const commands = { provision: provisionCloudRoot, init: initializeCloudRoot, check: checkCloudRoot, migrate: migrateCloudRoot, recover: recoverCloudRoot };
try {
  const command = process.argv[2];
  if (!Object.hasOwn(commands, command) || process.argv.length !== 3) throw new Error("cloud_command_invalid");
  console.log(JSON.stringify(commands[command](), null, 2));
} catch (error) {
  console.error(JSON.stringify({ error: error.code?.startsWith("cloud_") ? error.code : error.message?.startsWith("cloud_") ? error.message : "cloud_operation_failed" }));
  process.exitCode = 1;
}
