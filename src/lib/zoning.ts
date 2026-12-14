import { memberWwn } from "./connectivity";
import { context, zoneKey } from "./model";
import type { Session, SwitchState, Zone, ZoneDatabase } from "./model";

const namePattern = /^[a-zA-Z][\w.-]{0,63}$/;
export const wwnPattern = /^(?:[0-9a-f]{2}:){7}[0-9a-f]{2}$/i;
export function zoneMode(s: SwitchState, vsan: number) {
  const settings = s.baseline.global;
  return (
    settings[`zone mode vsan ${vsan}`]?.split(" ")[2] ??
    settings["system default zone mode"]?.split(" ")[4] ??
    "basic"
  );
}

const tables = ["zones", "zoneSets", "aliases"] as const;
function readDatabase(s: SwitchState, vsan: number): ZoneDatabase {
  const db: ZoneDatabase = {
    zones: {},
    zoneSets: {},
    aliases: {},
    activeZoneSets: {},
  };
  for (const table of tables)
    for (const [key, item] of Object.entries(s[table]))
      if (item.vsan === vsan) db[table][key] = item;
  if (s.activeZoneSets[vsan]) db.activeZoneSets[vsan] = s.activeZoneSets[vsan];
  return db;
}
function replaceDatabase(s: SwitchState, vsan: number, db: ZoneDatabase) {
  for (const table of tables) {
    for (const [key, item] of Object.entries(s[table]))
      if (item.vsan === vsan) delete s[table][key];
    Object.assign(s[table], db[table]);
  }
  delete s.activeZoneSets[vsan];
  Object.assign(s.activeZoneSets, db.activeZoneSets);
}

function databaseLines(db: ZoneDatabase, vsan: number) {
  const lines: string[] = [];
  for (const [kind, objects] of [
    ["fcalias", db.aliases],
    ["zone", db.zones],
    ["zoneset", db.zoneSets],
  ] as const) {
    for (const z of Object.values(objects)) {
      const header = `${kind} name ${z.name} vsan ${vsan}`;
      lines.push(header, ...z.members.map((m) => `${header} member ${m}`));
    }
  }
  const active = db.activeZoneSets[vsan];
  if (active) {
    const header = `zoneset activate name ${active.name} vsan ${vsan}`;
    lines.push(header);
    for (const z of active.zones)
      lines.push(
        ...z.members.map(
          (m) =>
            `active zone ${z.name} member ${m}${z.resolved?.[m] ? " -> " + z.resolved[m].join(",") : ""}`,
        ),
      );
  }
  return lines;
}

export function showPending(s: SwitchState, vsan: number, diff: boolean) {
  const pending = s.pendingZones[vsan];
  if (!pending) return "No pending changes.";
  const next = databaseLines(pending, vsan);
  if (!diff) return next.join("\n") || "Pending database is empty.";
  const current = databaseLines(readDatabase(s, vsan), vsan);
  const before = new Set(current),
    after = new Set(next);
  return (
    [
      ...current.filter((l) => !after.has(l)).map((l) => "- " + l),
      ...next.filter((l) => !before.has(l)).map((l) => "+ " + l),
    ].join("\n") || "No differences."
  );
}

function tableFor(kind: string) {
  return kind === "zone"
    ? "zones"
    : kind === "zoneset"
      ? "zoneSets"
      : "aliases";
}

// Enhanced mode keeps the entire candidate for just this VSAN outside the
// running snapshot. Even an activation changes forwarding only at commit.
export function configureZoning(s: SwitchState, session: Session, raw: string) {
  const c = context(session);
  const finish = raw.match(
    /^(zone commit|no zone commit|zone abort|clear zone lock) vsan (\d+)$/,
  );
  const def = raw.match(/^(no )?(zone|zoneset|fcalias) name (\S+) vsan (\d+)$/);
  const edit = raw.match(
    /^(zone|zoneset|fcalias) (clone|rename) (\S+) (\S+) vsan (\d+)$/,
  );
  const activate = raw.match(/^(no )?zoneset activate name (\S+) vsan (\d+)$/);
  const restore = raw.match(/^copy active-zoneset full-zoneset vsan (\d+)$/);
  const member = raw.match(/^(no )?member (.+)$/);
  const isChild =
    c.mode === "zone" || c.mode === "fcalias" || c.mode === "zoneset";
  const id =
    finish?.[2] ??
    def?.[4] ??
    edit?.[5] ??
    activate?.[3] ??
    restore?.[1] ??
    (member && isChild ? c.vsan : undefined);
  if (id === undefined) return null;
  const vsan = Number(id);
  const fail = (output: string) => ({ output: "% " + output, error: true });
  const ok = (output = "") => ({ output, error: false });
  if (!s.vsans[vsan]) return fail(`VSAN ${vsan} does not exist.`);
  const leaveChild = () => {
    if (isChild && c.vsan === vsan) session.stack.pop();
  };
  if (finish) {
    const pending = s.pendingZones[vsan];
    if (!pending) return fail(`No pending zoning session in VSAN ${vsan}.`);
    const commit = finish[1] === "zone commit";
    if (commit) {
      replaceDatabase(s, vsan, pending);
      s.revision++;
    }
    delete s.pendingZones[vsan];
    leaveChild();
    const output = `Zoning changes ${commit ? "committed" : "discarded"} in VSAN ${vsan}.`;
    s.logs.push(`%ZONE-5-SESSION: ${output}`);
    return ok(output);
  }
  const enhanced = zoneMode(s, vsan) === "enhanced";
  const db = enhanced
    ? (s.pendingZones[vsan] ?? structuredClone(readDatabase(s, vsan)))
    : s;
  const changed = (output = "") => {
    if (enhanced) s.pendingZones[vsan] = db;
    else s.revision++;
    return ok(output);
  };
  const active = db.activeZoneSets[vsan];
  if (restore) {
    if (!active) return fail("No active zoneset.");
    for (const z of active.zones)
      db.zones[zoneKey(z.name, vsan)] = {
        name: z.name,
        vsan,
        members: [...z.members],
      };
    db.zoneSets[zoneKey(active.name, vsan)] = {
      name: active.name,
      vsan,
      members: active.zones.map((z) => z.name),
    };
    return changed(
      `Copied active zoneset ${active.name} into the full database.`,
    );
  }
  if (edit) {
    const [, kind, op, from, to] = edit;
    const table = db[tableFor(kind)];
    const source = table[zoneKey(from, vsan)];
    if (!source) return fail("Source does not exist.");
    if (!namePattern.test(to)) return fail("Invalid destination name.");
    if (table[zoneKey(to, vsan)]) return fail("Destination already exists.");
    if (op === "rename") {
      if (kind === "zoneset" && active?.name === from)
        return fail("Deactivate the active zoneset before renaming it.");
      delete table[zoneKey(from, vsan)];
      if (kind === "zone" || kind === "fcalias") {
        const prefix = kind === "zone" ? "" : "fcalias ";
        const refs = kind === "zone" ? db.zoneSets : db.zones;
        for (const obj of Object.values(refs))
          if (obj.vsan === vsan)
            obj.members = obj.members.map((m) =>
              m === prefix + from ? prefix + to : m,
            );
      }
      leaveChild();
    }
    table[zoneKey(to, vsan)] = { ...structuredClone(source), name: to };
    return changed();
  }
  if (def) {
    const [, no, kind, name] = def;
    const table = db[tableFor(kind)],
      key = zoneKey(name, vsan);
    if (!namePattern.test(name)) return fail("Invalid name.");
    if (no) {
      if (!table[key]) return fail(`${kind} ${name} does not exist.`);
      if (kind === "zoneset" && active?.name === name)
        return fail("Deactivate the zoneset before deleting it.");
      if (
        kind === "zone" &&
        Object.values(db.zoneSets).some(
          (z) => z.vsan === vsan && z.members.includes(name),
        )
      )
        return fail("Zone is a member of a zoneset. Remove membership first.");
      if (
        kind === "fcalias" &&
        Object.values(db.zones).some(
          (z) => z.vsan === vsan && z.members.includes("fcalias " + name),
        )
      )
        return fail("FC alias is a member of a zone. Remove membership first.");
      delete table[key];
      leaveChild();
      return changed();
    }
    session.stack = [
      { mode: "exec" },
      { mode: "config" },
      { mode: kind as "zone" | "zoneset" | "fcalias", key, vsan },
    ];
    if (table[key]) return ok();
    table[key] = { name, vsan, members: [] };
    return changed();
  }
  if (activate) {
    const [, no, name] = activate;
    if (no) {
      if (active?.name !== name) return fail("Zoneset is not active.");
      delete db.activeZoneSets[vsan];
    } else {
      if (
        s.baseline.global[`zoneset overwrite-control vsan ${vsan}`] &&
        active &&
        active.name !== name
      )
        return fail(
          "Zoneset overwrite-control prevents replacing a different active zoneset. Deactivate it first.",
        );
      const set = db.zoneSets[zoneKey(name, vsan)];
      if (!set) return fail(`Zoneset ${name} does not exist in VSAN ${vsan}.`);
      if (!set.members.length) return fail("Cannot activate an empty zoneset.");
      const zones: Zone[] = [];
      for (const item of set.members) {
        const z = db.zones[zoneKey(item, vsan)];
        if (!z?.members.length)
          return fail(`Zone ${item} is undefined or empty.`);
        const resolved: Record<string, string[]> = {};
        for (const m of z.members) {
          if (!/^(?:device-alias|fcalias) /.test(m)) continue;
          resolved[m] = memberWwn({ ...s, aliases: db.aliases }, m, vsan);
          if (!resolved[m].length) return fail(`Unresolved zone member: ${m}`);
        }
        zones.push({ ...structuredClone(z), resolved });
      }
      db.activeZoneSets[vsan] = { name, zones };
    }
    if (enhanced)
      return changed(
        `Pending ${no ? "deactivation" : "activation"}. Use zone commit vsan ${vsan}.`,
      );
    const output = `Zoneset ${name} ${no ? "deactivated" : "activated"} in VSAN ${vsan}.`;
    s.logs.push("%ZONE-5-ACTIVATION: " + output);
    return changed(output);
  }
  if (!member || !isChild) return null;
  const z = db[tableFor(c.mode)][c.key!];
  if (!z) return fail("Re-enter the zoning object first.");
  let text = member[2];
  if (c.mode === "zoneset") {
    if (
      !namePattern.test(text) ||
      (!member[1] && !db.zones[zoneKey(text, vsan)])
    )
      return fail("Zone does not exist in this VSAN.");
  } else {
    const value = text.match(
      /^(pwwn|fcid|fcalias|device-alias|interface) (\S+)$/,
    );
    if (!value || (c.mode === "fcalias" && value[1] !== "pwwn"))
      return fail("Invalid member type.");
    const [, type, name] = value;
    if (type === "pwwn" && !wwnPattern.test(name)) return fail("Invalid pWWN.");
    if (type === "fcid" && !/^0x[\da-f]{6}$/i.test(name))
      return fail("Invalid FCID.");
    if (type === "interface" && !s.ports[name])
      return fail("Interface does not exist.");
    if (["fcalias", "device-alias"].includes(type) && !namePattern.test(name))
      return fail("Invalid alias name.");
    if (type === "pwwn" || type === "fcid") text = text.toLowerCase();
  }
  z.members = z.members.filter((m) => m !== text);
  if (!member[1]) z.members.push(text);
  return changed();
}
