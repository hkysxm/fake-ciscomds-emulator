import { snapshot } from "./model";
import type { ConfigSnapshot, Session, SwitchState } from "./model";
import { runningConfig } from "./show";

// Include the parent command in the comparison so moving an identical child
// between interfaces (or zones) is visible and ordering alone is ignored.
function configEntries(config: ConfigSnapshot) {
  let parent = "";
  const entries = new Set<string>();
  for (const line of runningConfig(config).split("\n")) {
    if (!line || line === "exit" || line.startsWith("!")) continue;
    if (!line.startsWith(" ")) parent = line;
    entries.add(line.startsWith(" ") ? `${parent} / ${line.trim()}` : line);
  }
  for (const [vsan, set] of Object.entries(config.activeZoneSets))
    for (const z of set.zones)
      for (const member of z.members) {
        const resolved = z.resolved?.[member];
        entries.add(
          `active zoneset ${set.name} vsan ${vsan} / ${z.name} / ${member}${resolved ? " -> " + resolved.join(",") : ""}`,
        );
      }
  return entries;
}

function diff(from: ConfigSnapshot, to: ConfigSnapshot) {
  const a = configEntries(from),
    b = configEntries(to);
  return (
    [
      ...[...a].filter((l) => !b.has(l)).map((l) => "- " + l),
      ...[...b].filter((l) => !a.has(l)).map((l) => "+ " + l),
    ].join("\n") || "No differences."
  );
}

function restore(s: SwitchState, session: Session, config: ConfigSnapshot) {
  // A config rollback does not reconnect endpoints or rewrite traffic counters.
  const next = structuredClone(config);
  for (const p of Object.values(next.ports)) {
    const { connected, wwn, role, rx, tx, crc } = s.ports[p.id];
    Object.assign(p, { connected, wwn, role, rx, tx, crc });
  }
  next.baseline.version = s.baseline.version;
  next.baseline.images = s.baseline.images;
  Object.assign(s, next);
  s.revision++;
  session.stack = [{ mode: "exec" }];
}

export function configFiles(s: SwitchState, session: Session, raw: string) {
  const ok = (output: string) => ({ output, error: false });
  const fail = (output: string) => ({ output: "% " + output, error: true });
  const get = (ref: string) =>
    ref === "running-config"
      ? s
      : ref === "startup-config"
        ? s.saved
        : s.backups[ref];
  const dir = raw === "dir" || /^dir bootflash:\/?$/.test(raw);
  if (dir || raw === "show checkpoint summary" || raw === "show checkpoint") {
    const prefix = dir ? "bootflash:" : "checkpoint ";
    const entries = Object.keys(s.backups).filter((key) =>
      key.startsWith(prefix),
    );
    const rows = entries.map(
      (key) =>
        `${runningConfig(s.backups[key]).length} chars  ${key.slice(prefix.length)}`,
    );
    return ok(
      [
        dir
          ? "bootflash:/ (simulated configuration files)"
          : "Local checkpoints",
        ...rows,
        `Total: ${entries.length}`,
      ].join("\n"),
    );
  }
  const save = raw.match(
    /^(?:checkpoint ([\w-][\w.-]{0,63})|copy (running-config|startup-config) bootflash:\/?([\w-][\w.-]{0,63}))$/,
  );
  if (save) {
    if (save[1] === "summary") return fail("Reserved checkpoint name.");
    const key = save[1] ? "checkpoint " + save[1] : "bootflash:" + save[3];
    if (s.backups[key])
      return fail(
        "Name already exists. Choose another name or delete the previous copy.",
      );
    const config = get(save[2] ?? "running-config");
    if (!config) return fail("Startup configuration is empty.");
    s.backups[key] = snapshot(config);
    return ok(`Saved ${key}.`);
  }
  const file = raw.match(
    /^(?:(show|no) checkpoint ([\w.-]+)|(show file|delete|copy) bootflash:\/?([\w.-]+)( startup-config)?)$/,
  );
  if (file) {
    const action = file[1] ?? file[3];
    if ((action === "copy") !== !!file[5])
      return fail("Use copy bootflash:<file> startup-config.");
    const key = file[2] ? "checkpoint " + file[2] : "bootflash:" + file[4];
    const config = s.backups[key];
    if (!config) return fail("Saved configuration not found.");
    if (action === "show" || action === "show file")
      return ok(runningConfig(config));
    if (action === "copy") {
      s.saved = structuredClone(config);
      return ok(
        "Startup configuration restored. Running configuration unchanged.",
      );
    }
    delete s.backups[key];
    return ok(`Deleted ${key}.`);
  }
  const compare = raw.match(
    /^show diff rollback-patch (running-config|startup-config|checkpoint [\w.-]+) (running-config|startup-config|checkpoint [\w.-]+)$/,
  );
  if (compare || raw === "show running-config diff") {
    const from = get(compare?.[1] ?? "startup-config");
    const to = get(compare?.[2] ?? "running-config");
    if (!from || !to) return fail("Configuration to compare not found.");
    return ok(diff(from, to));
  }
  const rollback = raw.match(
    /^rollback running-config (checkpoint [\w.-]+|startup-config|file bootflash:\/?[\w.-]+)(?: atomic)?$/,
  );
  if (rollback) {
    const config = get(
      rollback[1].replace(/^file bootflash:\/?/, "bootflash:"),
    );
    if (!config) return fail("Configuration to restore not found.");
    if (
      Object.keys(s.pendingAliases).length ||
      Object.keys(s.pendingZones).length
    )
      return fail("Commit or discard pending alias and zoning sessions first.");
    restore(s, session, config);
    s.logs.push(`%SYSTEM-5-ROLLBACK: Restored ${rollback[1]}`);
    return ok("Rollback completed. Startup configuration unchanged.");
  }
  return null;
}
