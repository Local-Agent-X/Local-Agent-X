/**
 * The door's settings from the server's own command line, run by whoever holds
 * the machine (docs/hosting.md):
 *
 *   node dist/web-door/manage.js address https://agent.example.com
 *   node dist/web-door/manage.js add <name>      prints a new password, once
 *   node dist/web-door/manage.js remove <name>
 *   node dist/web-door/manage.js list
 */
import { pathToFileURL } from "node:url";
import { hashDoorPassword, makeDoorPassword } from "./passwords.js";
import { LOGIN_NAME, newDoorSettings, readDoorSettings, writeDoorSettings, type DoorSettings } from "./settings.js";

const USAGE = "Usage: manage.js address <https://name> | add <name> | remove <name> | list";

function existing(): DoorSettings {
  const settings = readDoorSettings();
  if (!settings) throw new Error("No web address is set yet. Run: manage.js address https://agent.example.com");
  return settings;
}

export async function runDoorCommand(args: readonly string[], print: (line: string) => void): Promise<void> {
  const [command, value = ""] = args;
  if (command === "address") {
    const before = readDoorSettings();
    writeDoorSettings(before ? { ...before, address: value } : newDoorSettings(value));
    print(`The web address is ${value}.`);
    return;
  }
  if (command === "list") {
    const settings = existing();
    print(`${settings.address}: ${Object.keys(settings.logins).join(", ") || "nobody can sign in yet"}`);
    return;
  }
  if (command !== "add" && command !== "remove") throw new Error(USAGE);
  const settings = existing();
  const name = value.toLowerCase();
  if (!LOGIN_NAME.test(name)) throw new Error("A username is 1 to 40 letters, numbers, dots, dashes or underscores.");
  if (command === "add") {
    const password = makeDoorPassword();
    const had = Object.hasOwn(settings.logins, name);
    settings.logins[name] = await hashDoorPassword(password);
    writeDoorSettings(settings);
    print(`${had ? "New password for" : "Added"} ${name}`);
    print(`  Username: ${name}`);
    print(`  Password: ${password}`);
    return;
  }
  if (!Object.hasOwn(settings.logins, name)) throw new Error(`There is no sign-in named ${name}.`);
  delete settings.logins[name];
  writeDoorSettings(settings);
  print(`Removed ${name}. Anyone signed in with it is out now.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // eslint-disable-next-line no-console -- a command's output
  runDoorCommand(process.argv.slice(2), (line) => console.log(line)).catch((e: unknown) => {
    // eslint-disable-next-line no-console -- a command's output
    console.error((e as Error).message);
    process.exitCode = 1;
  });
}
