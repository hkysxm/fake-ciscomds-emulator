import {
  fcid,
  hasFault,
  isUp,
  operationalMode,
  portStatus,
  resolvePorts,
  zoneKey,
} from "./model";
import type { Port, SwitchState, Vsan } from "./model";
import { zoneWwns } from "./connectivity";
import { wwnPattern } from "./zoning";
import { table } from "./table";

const isLogin = (s: SwitchState, p: Port) =>
  isUp(s, p) && operationalMode(p) === "F";

export function showRegistrations(s: SwitchState, q: string, selected: Port[]) {
  const query = q.match(
    /^(flogi|fcns) (?:database(?: (interface|pwwn|fcid|port-wwn) (\S+))?(?: (detail|details|summary|count))?|(summary|statistics))$/,
  );
  if (!query) return null;
  const [, type, key, value] = query;
  const format = query[4] ?? query[5];
  if (key === "interface" && !s.ports[value])
    return "% Interface does not exist.";
  if (key === "fcid" && !/^0x[\da-f]{6}$/i.test(value))
    return "% Invalid FCID.";
  if ((key === "pwwn" || key === "port-wwn") && !wwnPattern.test(value))
    return "% Invalid pWWN.";
  const ports = selected.filter((p) => {
    if (!isLogin(s, p)) return false;
    if (!key) return true;
    if (key === "interface") return p.id === value;
    if (key === "fcid") return fcid(s, p) === value.toLowerCase();
    return p.wwn === value.toLowerCase();
  });
  const total =
    type === "flogi"
      ? `Total number of flogi = ${ports.length}.`
      : `Total number of entries = ${ports.length}`;
  if (format === "count") return total;
  if (format === "summary" || format === "statistics") {
    const vsans = [...new Set(ports.map((p) => p.vsan))];
    return (
      table(
        ["VSAN", "Initiators", "Targets", "Total"],
        vsans.map((v) => {
          const group = ports.filter((p) => p.vsan === v);
          return [
            v,
            group.filter((p) => p.role === "Initiator").length,
            group.filter((p) => p.role === "Target").length,
            group.length,
          ];
        }),
        [8, 12, 10, 8],
      ) +
      "\n" +
      total
    );
  }
  if (format)
    return (
      ports
        .map((p) => {
          const aliases = Object.keys(s.deviceAliases).filter(
            (key) => s.deviceAliases[key] === p.wwn,
          );
          return [
            `VSAN: ${p.vsan}, FCID: ${fcid(s, p)}, Interface: ${p.id}`,
            `  port-wwn: ${p.wwn}`,
            `  node-wwn: ${p.wwn.replace(/^21:/, "20:")}`,
            "  FC4-types: scsi-fcp",
            `  FC4-features: ${p.role.toLowerCase()}`,
            `  symbolic-port-name: ${p.description}`,
            `  device-alias: ${aliases.join(", ") || "--"}`,
          ].join("\n");
        })
        .join("\n\n") || "No entries found."
    );
  if (type === "flogi")
    return (
      table(
        ["INTERFACE", "VSAN", "FCID", "PORT NAME", "NODE NAME"],
        ports.map((p) => [
          p.id,
          p.vsan,
          fcid(s, p),
          p.wwn,
          p.wwn.replace(/^21:/, "20:"),
        ]),
        [12, 6, 10, 25, 25],
      ) +
      "\n\n" +
      total
    );
  return (
    table(
      ["FCID", "TYPE", "PWWN", "FC4-TYPE:FEATURE", "VSAN"],
      ports.map((p) => [
        fcid(s, p),
        "N",
        p.wwn,
        `scsi-fcp:${p.role.toLowerCase()}`,
        p.vsan,
      ]),
      [10, 6, 25, 24, 6],
    ) +
    "\n\n" +
    total
  );
}

export function portCounters(s: SwitchState, p: Port) {
  const crc = p.crc + (hasFault(s, "crc-errors", p.id) ? 427 : 0);
  const starved = hasFault(s, "credit-starvation", p.id);
  return {
    crc,
    invalid: crc ? 12 : 0,
    linkFailures: hasFault(s, "link-down", p.id) ? 1 : 0,
    txWait: starved ? 18204 : 0,
    recoveries: starved ? 342 : 0,
    remaining: starved ? 0 : 16,
    discards: starved ? 9832 : 0,
    inputRate: isUp(s, p) ? 124928 : 0,
    outputRate: isUp(s, p) ? 248832 : 0,
  };
}

function counters(s: SwitchState, ports: Port[], field: string) {
  if (field === "counters errors" || field === "counters errors non-zero") {
    const rows = ports.map((p) => {
      const c = portCounters(s, p);
      return [p.id, c.crc, c.invalid, c.linkFailures, c.discards, c.recoveries];
    });
    return table(
      [
        "Interface",
        "CRC",
        "InvalidWords",
        "LinkFail",
        "TxDiscards",
        "CreditLoss",
      ],
      field.endsWith("non-zero")
        ? rows.filter((row) => row.slice(1).some(Boolean))
        : rows,
      [12, 9, 14, 10, 12, 12],
    );
  }
  if (field === "counters rates" || field === "counters rate")
    return table(
      ["Interface", "Input (bits/sec)", "Output (bits/sec)", "Status"],
      ports.map((p) => {
        const c = portCounters(s, p);
        return [p.id, c.inputRate, c.outputRate, portStatus(s, p)];
      }),
      [12, 18, 19, 22],
    );
  if (field === "bbcredit" || field === "counters slowport")
    return table(
      [
        "Interface",
        "Rx BB Credit",
        "Tx remaining",
        "TxWait",
        "Credit recoveries",
        "Tx discards",
      ],
      ports.map((p) => {
        const c = portCounters(s, p);
        return [
          p.id,
          p.bbCredit,
          c.remaining,
          c.txWait,
          c.recoveries,
          c.discards,
        ];
      }),
      [12, 14, 14, 10, 19, 12],
    );
  if (field === "description")
    return table(
      ["Interface", "Description"],
      ports.map((p) => [p.id, p.description || "--"]),
      [14, 50],
    );
  if (field === "switchport")
    return (
      ports
        .map((p) =>
          [
            `Name: ${p.id}`,
            `  Administrative Mode: ${p.mode}`,
            `  Operational Mode: ${isUp(s, p) ? operationalMode(p) : portStatus(s, p)}`,
            `  Access VSAN: ${p.vsan}`,
            `  Trunk mode: ${p.trunk ? "on" : "off"}`,
            `  Trunk allowed VSANs: ${p.allowedVsans.join(",") || "none"}`,
            `  Port-channel: ${p.portChannel ?? "--"}`,
          ].join("\n"),
        )
        .join("\n\n") || "No interfaces found."
    );
  if (field === "capabilities")
    return (
      ports
        .map(
          (p) =>
            `${p.id}\n  Type: Fibre Channel\n  Speed: 2000,4000,8000,16000,32000,auto\n  Port modes: F,E,auto\n  Trunk capable: yes\n  SFP: ${hasFault(s, "sfp-missing", p.id) ? "absent" : "32G shortwave"}`,
        )
        .join("\n\n") || "No interfaces found."
    );
  return null;
}

export function showDiagnostics(
  s: SwitchState,
  q: string,
  selected: Port[],
  vsans: Vsan[],
) {
  if (q === "wwn switch" || q === "switch wwn") return `Switch WWN: ${s.wwn}`;
  if (q === "vsan brief")
    return table(
      ["VSAN", "Name", "State", "Ports", "FLOGIs", "Active zoneset"],
      vsans.map((v) => {
        const ports = selected.filter((p) => p.vsan === v.id);
        return [
          v.id,
          v.name,
          v.suspended ? "suspended" : "active",
          ports.length,
          ports.filter((p) => isLogin(s, p)).length,
          s.activeZoneSets[v.id]?.name ?? "--",
        ];
      }),
      [6, 32, 12, 8, 8, 20],
    );
  const membership = q.match(/^vsan membership interface (fc\S+)$/);
  if (membership) {
    const ids = resolvePorts(s, membership[1]);
    if (!ids) return "% Invalid interface range.";
    return ids
      .map(
        (id) =>
          `${id}  vsan ${s.ports[id].vsan} (${s.vsans[s.ports[id].vsan].name})`,
      )
      .join("\n");
  }
  const int = q.match(
    /^interface(?: (fc\S+))? (counters (?:errors(?: non-zero)?|rates?|slowport)|bbcredit|switchport|capabilities|description)$/,
  );
  if (int) {
    const ids = int[1] ? resolvePorts(s, int[1]) : null;
    if (int[1] && !ids) return "% Invalid interface range.";
    return counters(
      s,
      ids ? selected.filter((p) => ids.includes(p.id)) : selected,
      int[2],
    );
  }
  const alias = q.match(/^device-alias (?:database )?(name|pwwn) (\S+)$/);
  if (alias) {
    if (alias[1] === "pwwn" && !wwnPattern.test(alias[2]))
      return "% Invalid pWWN.";
    return (
      Object.entries(s.deviceAliases)
        .filter(([name, wwn]) =>
          alias[1] === "name"
            ? name === alias[2]
            : wwn === alias[2].toLowerCase(),
        )
        .map(([name, wwn]) => `device-alias name ${name} pwwn ${wwn}`)
        .join("\n") || "No device-alias found."
    );
  }
  const analysis = q.match(
    /^zoneset (?:analysis|analyze)(?: active| name (\S+))?$/,
  );
  if (analysis) {
    return vsans
      .map((v) => {
        const active = s.activeZoneSets[v.id];
        const name = analysis[1] ?? active?.name;
        const set = name && s.zoneSets[zoneKey(name, v.id)];
        if (!name || (!set && analysis[1]))
          return `VSAN ${v.id}: No matching zoneset.`;
        const zones =
          analysis[1] && set
            ? set.members.map((key) => s.zones[zoneKey(key, v.id)])
            : active!.zones;
        const online = new Set(
          selected
            .filter((p) => p.vsan === v.id && isLogin(s, p))
            .map((p) => p.wwn),
        );
        const lines = [
          `VSAN ${v.id} zoneset ${name} (${analysis[1] ? "full" : "active"})`,
        ];
        for (const zone of zones) {
          const members = [...new Set(zoneWwns(s, zone))];
          const offline = members.filter((wwn) => !online.has(wwn));
          lines.push(
            `  ${zone.name}: ${members.length - offline.length}/${members.length} online`,
            ...offline.map((wwn) => `    offline: ${wwn}`),
          );
          if (members.length < 2)
            lines.push("    fewer than two resolved members");
        }
        return lines.join("\n");
      })
      .join("\n\n");
  }
  return null;
}
