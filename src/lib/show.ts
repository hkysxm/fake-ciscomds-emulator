import { baselineConfig } from "./baseline";
import type { ConfigSnapshot, SwitchState, Zone } from "./model";
import {
  fcid,
  hasFault,
  isUp,
  operationalMode,
  resolvePorts,
  portStatus,
  zoneKey,
} from "./model";
import { table } from "./table";
import {
  portCounters,
  showDiagnostics,
  showRegistrations,
} from "./diagnostics";
import { showPending, zoneMode, wwnPattern } from "./zoning";
import { memberWwn, zoneWwns } from "./connectivity";
export { table } from "./table";
export function runningConfig(s: ConfigSnapshot) {
  const lines = [
    "!Command: show running-config",
    "!Time: configuration snapshot",
    `version ${s.baseline.version}`,
    `hostname ${s.hostname}`,
    "",
    ...s.features.map((f) => `feature ${f}`),
    "",
    ...(s.gateway ? [`ip default-gateway ${s.gateway}`] : []),
    "interface mgmt0",
    ...(s.mgmtIp ? [`  ip address ${s.mgmtIp}`] : []),
    ...Object.values(s.baseline.sections["interface mgmt0"] ?? {}).map(
      (line) => "  " + line,
    ),
    ...(s.baseline.sections["interface mgmt0"]?.shutdown
      ? []
      : ["  no shutdown"]),
    "",
    "vsan database",
  ];
  for (const v of Object.values(s.vsans)) {
    lines.push(`  vsan ${v.id} name ${v.name}`);
    if (v.suspended) lines.push(`  vsan ${v.id} suspend`);
  }
  for (const p of Object.values(s.ports)) {
    if (
      !s.baseline.sections[`interface ${p.id}`] &&
      !p.description &&
      p.mode === "F" &&
      p.speed === 32 &&
      !p.adminDown &&
      p.vsan === 1 &&
      !p.trunk &&
      !p.portChannel &&
      !p.speedAuto &&
      p.bbCredit === 16 &&
      !p.beacon &&
      p.linkTraps &&
      p.allowedVsans.join(",") === "1,10,20"
    )
      continue;
    lines.push("", `interface ${p.id}`);
    lines.push(
      ...Object.values(s.baseline.sections[`interface ${p.id}`] ?? {}).map(
        (x) => `  ${x}`,
      ),
    );
    if (p.description) lines.push(`  description ${p.description}`);
    lines.push(
      `  switchport mode ${p.mode}`,
      `  switchport speed ${p.speedAuto ? "auto" : p.speed * 1000}`,
    );
    if (p.trunk) lines.push("  switchport trunk mode on");
    if (p.trunk || p.allowedVsans.join(",") !== "1,10,20")
      lines.push(
        `  switchport trunk allowed vsan ${p.allowedVsans.join(",") || "none"}`,
      );
    if (p.bbCredit !== 16)
      lines.push(`  switchport fcrxbbcredit ${p.bbCredit}`);
    if (p.beacon) lines.push("  beacon");
    if (!p.linkTraps) lines.push("  no snmp trap link-status");
    if (p.portChannel) lines.push(`  channel-group ${p.portChannel} force`);
    lines.push(`  ${p.adminDown ? "" : "no "}shutdown`);
  }
  lines.push("", "vsan database");
  Object.values(s.ports)
    .filter((p) => p.vsan !== 1)
    .forEach((p) => lines.push(`  vsan ${p.vsan} interface ${p.id}`));
  lines.push("", "device-alias database");
  Object.entries(s.deviceAliases).forEach(([name, wwn]) =>
    lines.push(`  device-alias name ${name} pwwn ${wwn}`),
  );
  lines.push("device-alias commit");
  Object.values(s.aliases).forEach((a) => {
    lines.push("", `fcalias name ${a.name} vsan ${a.vsan}`);
    a.members.forEach((m) => lines.push(`  member ${m}`));
  });
  Object.values(s.zones).forEach((z) => {
    lines.push("", `zone name ${z.name} vsan ${z.vsan}`);
    z.members.forEach((m) => lines.push(`  member ${m}`));
  });
  Object.values(s.zoneSets).forEach((z) => {
    lines.push("", `zoneset name ${z.name} vsan ${z.vsan}`);
    z.members.forEach((m) => lines.push(`  member ${m}`));
  });
  Object.entries(s.activeZoneSets).forEach(([v, z]) =>
    lines.push(`zoneset activate name ${z.name} vsan ${v}`),
  );
  Object.values(s.vsans).forEach((v) => {
    lines.push(
      `fcdomain domain ${v.domain} ${v.domainMode ?? "static"} vsan ${v.id}`,
    );
    if (v.priority !== 128)
      lines.push(`fcdomain priority ${v.priority} vsan ${v.id}`);
    if (v.defaultZone === "permit")
      lines.push(`zone default-zone permit vsan ${v.id}`);
  });
  s.ntpServers.forEach((n) => {
    if (!s.baseline.global[`ntp server ${n}`]) lines.push(`ntp server ${n}`);
  });
  if (s.snmpLocation) lines.push(`snmp-server location ${s.snmpLocation}`);
  if (s.snmpContact) lines.push(`snmp-server contact ${s.snmpContact}`);
  lines.push(...baselineConfig(s));
  for (const [id, p] of Object.entries(s.baseline.portChannels))
    lines.push(
      `interface port-channel ${id}`,
      ...Object.values(
        s.baseline.sections[`interface port-channel ${id}`] ?? {},
      ).map((x) => `  ${x}`),
      `  description ${p.description || "Port-channel"}`,
      `  switchport mode ${p.mode}`,
      `  switchport speed ${p.speedAuto ? "auto" : p.speed * 1000}`,
      `  switchport trunk mode ${p.trunk ? "on" : "off"}`,
      `  switchport trunk allowed vsan ${p.allowedVsans.join(",") || "none"}`,
      `  ${p.adminDown ? "" : "no "}shutdown`,
      "exit",
    );
  return lines.join("\n");
}
export function selectSections(
  lines: string[],
  matches: (line: string) => boolean,
) {
  const result: string[] = [];
  let include = false;
  for (const line of lines) {
    if (!line.startsWith(" ")) include = matches(line);
    if (include || (line.startsWith(" ") && matches(line))) result.push(line);
  }
  return result;
}

function formatZone(z: Zone) {
  return [
    `zone name ${z.name} vsan ${z.vsan}`,
    ...z.members.map((m) => `    ${m}`),
  ].join("\n");
}
export function show(s: SwitchState, cmd: string): string | null {
  const raw = cmd.slice(5).trim();
  const vsanMatch = raw.match(/\bvsan (\d+)\b/);
  const vsan = vsanMatch ? Number(vsanMatch[1]) : undefined;
  const q = raw
    .replace(/\s+vsan \d+\b/g, "")
    .trim()
    .replace(/^vsan \d+ membership$/, "vsan membership");
  const ports = Object.values(s.ports);
  let selected = ports.filter((p) => vsan === undefined || p.vsan === vsan);
  const vsans = Object.values(s.vsans).filter(
    (v) => vsan === undefined || v.id === vsan,
  );
  if (
    vsan !== undefined &&
    !(raw.startsWith("startup-config ")
      ? s.saved?.vsans[vsan]
      : s.vsans[vsan]) &&
    !["zone", "zone active", "zoneset", "zoneset active"].includes(q)
  )
    return `% VSAN ${vsan} does not exist`;
  const diagnostics = showDiagnostics(s, q, selected, vsans);
  if (diagnostics !== null) return diagnostics;
  if (q === "switchname") return s.hostname;
  if (q === "version")
    return `Cisco Nexus Operating System (NX-OS) Software\nTAC support: http://www.cisco.com/tac\nCopyright (c) 2002-2025, Cisco Systems, Inc. All rights reserved.\n\nSoftware\n  BIOS:      version 3.5.0\n  system:    version ${s.baseline.version}\n  system image file is: bootflash:///${s.baseline.images?.system ?? "m9700-sf4ek9-mz.9.4.2.bin"}\n\nHardware\n  cisco MDS ${s.model} (${s.model === "9710" ? "10 Slot Chassis" : "96-port 32G Fibre Channel"})\n  Intel(R) CPU with 16384 MB of memory\n  Processor Board ID ${s.serial}\n  Device name: ${s.hostname}\n  bootflash: 4000000 kB\n\nKernel uptime is 0 day(s), 4 hour(s), 12 minute(s)\nLast reset reason: Supervisor reset\n\n  [MDS Lab: local simulation · no physical hardware]`;
  const module = q.match(/^module (\d+)$/);
  if (module) {
    const [header, divider, ...rows] = show(s, "show module")!.split("\n");
    const row = rows.find((line) => line.split(" ")[0] === module[1]);
    return row ? [header, divider, row].join("\n") : "% Module not present.";
  }
  if (q === "system redundancy status" || q === "redundancy status")
    return s.model === "9710"
      ? "Redundancy mode: HA (simulated)\nSupervisor 5: active\nSupervisor 6: ha-standby"
      : "Fixed switch: single supervisor (simulated).";
  if (q === "system reset-reason")
    return (
      s.logs.filter((l) => l.startsWith("%SYSTEM-5-RELOAD")).at(-1) ??
      "Last reset reason: Supervisor reset (simulated)"
    );
  if (q === "module")
    return table(
      ["Mod", "Ports", "Module-Type", "Model", "Status"],
      s.model === "9710"
        ? [
            [1, 48, "48-port 32 Gbps Fibre Channel", "DS-X9648-1536K9", "ok"],
            [2, 48, "48-port 32 Gbps Fibre Channel", "DS-X9648-1536K9", "ok"],
            [3, 48, "48-port 32 Gbps Fibre Channel", "DS-X9648-1536K9", "ok"],
            [4, 48, "48-port 32 Gbps Fibre Channel", "DS-X9648-1536K9", "ok"],
            [5, 0, "Supervisor Module-4", "DS-X97-SF4-K9", "active *"],
            [6, 0, "Supervisor Module-4", "DS-X97-SF4-K9", "ha-standby"],
          ]
        : [
            [
              1,
              96,
              "96-port 32 Gbps Fibre Channel",
              "DS-C9396T-K9",
              "active *",
            ],
          ],
      [4, 6, 36, 22, 12],
    );
  if (q === "inventory" || q === "hardware")
    return `NAME: "Chassis", DESCR: "MDS ${s.model} chassis"\nPID: ${s.model === "9710" ? "DS-C9710" : "DS-C9396T-K9"}, VID: V01, SN: ${s.serial}\n\n${s.model === "9710" ? 'NAME: "Slot 1", DESCR: "48-port 32G Fibre Channel Module"\nPID: DS-X9648-1536K9, VID: V01, SN: JAE21490101' : 'NAME: "Slot 1", DESCR: "96-port 32G Fibre Channel Switch"\nPID: DS-C9396T-K9, VID: V01, SN: JAE22510B02'}`;
  if (q === "interface transceiver details" || q === "interface transceiver")
    return selected
      .map((p) => show(s, `show interface ${p.id} transceiver details`))
      .join("\n");
  if (/^interface port-channel\s*\d+$/.test(q)) {
    const id = q.match(/(\d+)$/)![1],
      p = s.baseline.portChannels[id];
    return p
      ? `port-channel${id}\n  Description: ${p.description}\n  Mode: ${p.mode}, trunk: ${p.trunk ? "on" : "off"}\n  Speed: ${p.speed} Gbps\n  Allowed VSANs: ${p.allowedVsans.join(",")}\n  Members: ${
          ports
            .filter((x) => x.portChannel === +id)
            .map((x) => x.id)
            .join(",") || "none"
        }`
      : "% Port-channel does not exist";
  }
  if (q === "clock") {
    const timezone = s.baseline.global["clock timezone"]?.match(
      /^clock timezone (\S+) (-?\d+) (\d+)$/,
    );
    const offset = timezone
      ? (+timezone[2] * 60 + (+timezone[2] < 0 ? -1 : 1) * +timezone[3]) * 60000
      : 0;
    return new Date(Date.now() + offset)
      .toISOString()
      .replace("T", " ")
      .replace("Z", ` ${timezone?.[1] ?? "UTC"}`);
  }
  if (q === "system uptime")
    return "System start time: 00:00:00 UTC\nSystem uptime: 0 days, 4 hours, 12 minutes (simulated)";
  if (q.startsWith("environment")) {
    if (
      ![
        "environment",
        "environment temperature",
        "environment power",
        "environment fan",
      ].includes(q)
    )
      return null;
    const temp = table(
      ["Module", "Sensor", "MajorThresh", "MinorThres", "CurTemp", "Status"],
      [
        [1, "Intake", "75 C", "60 C", "28 C", "Ok"],
        [1, "Outlet", "85 C", "70 C", "37 C", "Ok"],
      ],
      [7, 15, 12, 12, 10, 8],
    );
    const power = table(
      ["PS", "Model", "Power (Watts)", "Status"],
      [
        [1, "DS-CAC-3000W", 3000, "Ok"],
        [2, "DS-CAC-3000W", 3000, "Ok"],
      ],
      [4, 22, 16, 10],
    );
    const fan = table(
      ["Fan", "Model", "Direction", "Status"],
      [
        [1, "DS-C9710-FAN", "Front-to-Back", "Ok"],
        [2, "DS-C9710-FAN", "Front-to-Back", "Ok"],
      ],
      [4, 22, 18, 10],
    );
    return q.endsWith("temperature")
      ? temp
      : q.endsWith("power")
        ? power
        : q.endsWith("fan")
          ? fan
          : `${temp}\n\n${power}\n\n${fan}`;
  }
  const brief = q.match(/^interface (fc\S+) (?:brief|status)$/i);
  if (brief) {
    const ids = resolvePorts(s, brief[1]);
    if (!ids) return "% Invalid interface range.";
    selected = selected.filter((p) => ids.includes(p.id));
  }
  if (brief || q === "interface brief" || q === "interface status")
    return (
      table(
        [
          "Interface",
          "Vsan",
          "Admin",
          "Admin",
          "Status",
          "SFP",
          "Oper",
          "Oper",
          "Port",
        ],
        selected.map((p) => [
          p.id,
          p.vsan,
          p.mode,
          p.trunk ? "on" : "off",
          portStatus(s, p),
          hasFault(s, "sfp-missing", p.id) ? "absent" : "sfp",
          isUp(s, p) ? operationalMode(p) : "--",
          isUp(s, p) ? `${p.speed}G` : "--",
          p.portChannel ?? "--",
        ]),
        [10, 5, 6, 6, 23, 7, 5, 7, 5],
      ) + "\n\nAdmin: mode / trunk   Oper: mode / speed"
    );
  if (q === "interface counters detailed" || q === "interface")
    return (
      selected
        .map((p) =>
          show(
            s,
            "show interface " +
              p.id +
              (q === "interface" ? "" : " counters detailed"),
          ),
        )
        .join("\n\n") || "No interfaces found."
    );
  const range = q.match(
    /^interface (fc\S*[-,]\S+)( (?:counters(?: detailed)?|transceiver(?: details)?))?$/i,
  );
  if (range) {
    const ids = resolvePorts(s, range[1]);
    if (!ids) return "% Invalid interface range.";
    return (
      ids
        .filter((id) => selected.includes(s.ports[id]))
        .map((id) => show(s, `show interface ${id}${range[2] ?? ""}`))
        .join("\n\n") || "No interfaces found."
    );
  }
  if (q === "interface counters")
    return table(
      ["Interface", "Rx bytes", "Tx bytes", "CRC errors"],
      selected.map((p) => [p.id, p.rx, p.tx, portCounters(s, p).crc]),
      [12, 17, 17, 12],
    );
  const trunkPort = q.match(/^interface (fc\S+) trunk$/);
  const trunkIds = trunkPort && resolvePorts(s, trunkPort[1]);
  if (trunkPort && !trunkIds) return "% Invalid interface range.";
  if (trunkIds || q === "interface trunk")
    return table(
      ["Interface", "Mode", "Status", "Allowed VSANs", "Active VSANs"],
      ports
        .filter(
          (p) =>
            p.trunk &&
            (!trunkIds || trunkIds.includes(p.id)) &&
            (vsan === undefined || p.allowedVsans.includes(vsan)),
        )
        .map((p) => [
          p.id,
          "on",
          isUp(s, p) ? "trunking" : portStatus(s, p),
          p.allowedVsans.join(","),
          (isUp(s, p) ? p.allowedVsans : [])
            .filter((v) => s.vsans[v] && !s.vsans[v].suspended)
            .join(","),
        ]),
      [12, 8, 24, 20, 20],
    );
  const int = q.match(
    /^interface (fc\d+\/\d+)(?: (counters(?: detailed)?|transceiver(?: details)?|brief))?$/i,
  );
  if (int) {
    const p = s.ports[int[1].toLowerCase()];
    if (!p) return `% Interface ${int[1]} does not exist`;
    const status = portStatus(s, p),
      c = portCounters(s, p),
      crc = c.crc;
    if (int[2]?.startsWith("transceiver"))
      return hasFault(s, "sfp-missing", p.id)
        ? `${p.id}\n  sfp is not present`
        : `${p.id}\n  sfp is present\n  Name is CISCO-AVAGO\n  Part Number is AFBR-57G5MZ-CS1\n  Type is 32G FC Shortwave\n  Wavelength is 850 nm\n  Cisco pid is DS-SFP-FC32G-SW\n  Temperature: 35.20 C\n  Voltage: 3.30 V\n  Current: 6.10 mA\n  Tx Power: -2.30 dBm\n  Rx Power: ${hasFault(s, "link-down", p.id) ? "-40.00" : hasFault(s, "crc-errors", p.id) ? "-13.50" : "-3.10"} dBm`;
    if (int[2]?.startsWith("counters"))
      return `${p.id}\n  ${p.rx} bytes input, ${Math.floor(p.rx / 2048)} frames input\n  ${p.tx} bytes output, ${Math.floor(p.tx / 2048)} frames output\n  ${crc} CRC errors, ${c.invalid} invalid transmission words\n  ${c.linkFailures} link failures, 0 loss of sync, 0 loss of signal\n  ${c.txWait} TxWait (2.5us ticks)\n  ${c.recoveries} credit loss recoveries\n  ${c.remaining} transmit B2B credits remaining\n  ${c.discards} transmit discards\n  0 input OLS, 0 output OLS\n  ${crc} input errors, 0 output errors`;
    return `${p.id} is ${isUp(s, p) ? "up" : "down"} (${status})\n  ${p.description ? `Description: ${p.description}\n  ` : ""}Hardware is Fibre Channel, SFP is ${hasFault(s, "sfp-missing", p.id) ? "absent" : "short wave laser"}\n  Port WWN is 20:${(parseInt(fcid(s, p).slice(4, 6), 16) + 1).toString(16).padStart(2, "0")}:${s.wwn.slice(6)}\n  Admin port mode is ${p.mode}, trunk mode is ${p.trunk ? "on" : "off"}\n  snmp link state traps are ${p.linkTraps ? "enabled" : "disabled"}\n  Port mode is ${isUp(s, p) ? operationalMode(p) : "--"}, FCID is ${fcid(s, p)}\n  Port vsan is ${p.vsan}\n  Speed is ${isUp(s, p) ? `${p.speed} Gbps` : "auto"}\n  Beacon is turned ${p.beacon ? "on" : "off"}\n  Transmit B2B Credit is ${c.remaining}\n  Receive B2B Credit is ${p.bbCredit}\n  MTU 2112 bytes\n  5 minutes input rate ${c.inputRate} bits/sec\n  5 minutes output rate ${c.outputRate} bits/sec\n  ${p.rx} bytes input, ${p.tx} bytes output\n  ${crc} CRC errors`;
  }
  if (q === "vsan" || /^vsan \d+$/.test(q)) {
    const id = q.match(/^vsan (\d+)$/)?.[1];
    const list = id ? vsans.filter((v) => v.id === Number(id)) : vsans;
    return list.length
      ? list
          .map(
            (v) =>
              `vsan ${v.id} information\n  name: ${v.name}\n  state: ${v.suspended ? "suspended" : "active"}\n  interoperability mode: default\n  loadbalancing: src-id/dst-id/oxid\n  operational state: ${v.suspended ? "down" : "up"}`,
          )
          .join("\n\n")
      : `% VSAN ${id} does not exist`;
  }
  if (q === "vsan membership")
    return vsans
      .map(
        (v) =>
          `vsan ${v.id} interfaces:\n  ${
            ports
              .filter((p) => p.vsan === v.id)
              .map((p) => p.id)
              .join("  ") || "(none)"
          }`,
      )
      .join("\n\n");
  if (/^(flogi|fcns) /.test(q)) return showRegistrations(s, q, selected);
  if (q === "fcdomain address-allocation")
    return vsans
      .map((v) => {
        const entries = selected.filter(
          (p) => p.vsan === v.id && isUp(s, p) && operationalMode(p) === "F",
        );
        return (
          `VSAN ${v.id} Domain ID: ${v.domain}\n` +
          table(
            ["Interface", "FCID", "pWWN"],
            entries.map((p) => [p.id, fcid(s, p), p.wwn]),
            [12, 12, 25],
          ) +
          `\nAllocated FCIDs: ${entries.length}`
        );
      })
      .join("\n\n");
  if (q === "fcdomain" || q === "fcdomain domain-list")
    return vsans
      .map((v) =>
        q.endsWith("domain-list")
          ? `VSAN ${v.id}\n${table(
              ["Domain ID", "WWN", "Role"],
              [
                [v.domain, s.wwn, "Local, Principal"],
                [
                  s.model === "9710" ? v.domain + 1 : Math.max(1, v.domain - 1),
                  s.model === "9710"
                    ? "20:00:00:0d:ec:93:96:00"
                    : "20:00:00:0d:ec:97:10:00",
                  "Remote",
                ],
              ],
              [12, 26, 18],
            )}`
          : `The local switch is the Principal Switch.\nVSAN ${v.id}:\n  Local switch WWN: ${s.wwn}\n  Running fabric name: ${s.wwn}\n  Running priority: ${v.priority ?? s.fcdomainPriority}\n  Current domain ID: ${v.domain} (${v.domainMode ?? "static"})\n  State: ${v.suspended ? "Suspended" : "Stable"}`,
      )
      .join("\n\n");
  const fspfInterface = q.match(/^fspf interface(?: (fc\d+\/\d+))?$/);
  if (fspfInterface?.[1] && !s.ports[fspfInterface[1]])
    return "% Interface does not exist.";
  if (
    fspfInterface ||
    q === "topology" ||
    q === "fspf" ||
    q === "fspf database" ||
    q === "fcroute"
  )
    return vsans
      .map(
        (v) =>
          `VSAN ${v.id}\n${table(
            ["Interface", "Peer domain", "State", "Cost"],
            ports
              .filter(
                (p) =>
                  (!fspfInterface?.[1] || fspfInterface[1] === p.id) &&
                  operationalMode(p) === "E" &&
                  (p.trunk ? p.allowedVsans.includes(v.id) : p.vsan === v.id),
              )
              .map((p) => [
                p.id,
                s.model === "9710" ? v.domain + 1 : Math.max(1, v.domain - 1),
                isUp(s, p) && !v.suspended ? "FULL" : "DOWN",
                500,
              ]),
            [14, 14, 12, 8],
          )}`,
      )
      .join("\n\n");
  if (
    q === "zone pending" ||
    q === "zone pending-diff" ||
    q === "zoneset pending"
  )
    return vsans
      .map(
        (v) =>
          `VSAN ${v.id}\n${showPending(s, v.id, q === "zone pending-diff")}`,
      )
      .join("\n\n");
  const zoneQuery = q.match(
    /^zone( active)?(?: name (\S+)| member(?: (pwwn|device-alias|fcalias|fcid|interface) (\S+))?)?$/,
  );
  if (zoneQuery) {
    const [, active, name, type, value] = zoneQuery;
    const zones = active
      ? Object.values(s.activeZoneSets).flatMap((z) => z.zones)
      : Object.values(s.zones);
    if (type === "pwwn" && !wwnPattern.test(value)) return "% Invalid pWWN.";
    if (type === "fcid" && !/^0x[0-9a-f]{6}$/i.test(value))
      return "% Invalid FCID.";
    if (type === "interface" && !s.ports[value])
      return "% Interface does not exist.";
    return (
      zones
        .filter((z) => {
          if (vsan !== undefined && z.vsan !== vsan) return false;
          if (name) return z.name === name;
          if (!type) return true;
          const member = `${type} ${value}`;
          if (z.members.includes(member)) return true;
          const candidates = memberWwn(s, member, z.vsan);
          return zoneWwns(s, z).some((wwn) => candidates.includes(wwn));
        })
        .map(formatZone)
        .join("\n\n") || "No zones found."
    );
  }
  if (q === "zone status")
    return vsans
      .map(
        (v) =>
          `VSAN: ${v.id}\n  default-zone: ${v.defaultZone}\n  distribute: ${s.baseline.global[`zoneset distribute full vsan ${v.id}`] || s.baseline.global["system default zone distribute"]?.endsWith("full") ? "full" : "active only"}\n  mode: ${zoneMode(s, v.id)}\n  session: ${s.pendingZones[v.id] ? "pending (local)" : "none"}\n  overwrite-control: ${s.baseline.global[`zoneset overwrite-control vsan ${v.id}`] ? "enabled" : "disabled"}\n  hard-zoning: enabled\n  Full Zoning Database:\n    Zonesets: ${Object.values(s.zoneSets).filter((z) => z.vsan === v.id).length}  Zones: ${Object.values(s.zones).filter((z) => z.vsan === v.id).length}\n  Active Zoning Database:\n    Zoneset: ${s.activeZoneSets[v.id]?.name ?? "none"}  Zones: ${s.activeZoneSets[v.id]?.zones.length ?? 0}\n  Access simulation: ${s.faults.some((f) => f.id === "zoning-block" && s.ports[f.port]?.vsan === v.id) ? "DENIED (injected zoning fault)" : "normal"}`,
      )
      .join("\n\n");
  if (
    q === "zoneset" ||
    q === "zoneset active" ||
    q.startsWith("zoneset name ")
  ) {
    if (q === "zoneset active")
      return (
        Object.entries(s.activeZoneSets)
          .filter(([v]) => vsan === undefined || Number(v) === vsan)
          .map(
            ([v, z]) =>
              `zoneset name ${z.name} vsan ${v}\n${z.zones
                .map((z) =>
                  formatZone(z)
                    .split("\n")
                    .map((l) => `  ${l}`)
                    .join("\n"),
                )
                .join("\n")}`,
          )
          .join("\n\n") || "No active zoneset."
      );
    return (
      Object.values(s.zoneSets)
        .filter(
          (z) =>
            (vsan === undefined || z.vsan === vsan) &&
            (!q.startsWith("zoneset name ") || z.name === q.slice(13)),
        )
        .map(
          (z) =>
            `zoneset name ${z.name} vsan ${z.vsan}\n${z.members.map((m) => `  member ${m}${s.zones[zoneKey(m, z.vsan)] ? "" : " (not defined)"}`).join("\n")}`,
        )
        .join("\n\n") || "No zonesets found."
    );
  }
  const aliasMember = q.match(/^fcalias member pwwn (\S+)$/);
  if (aliasMember && !wwnPattern.test(aliasMember[1])) return "% Invalid pWWN.";
  if (aliasMember || q === "fcalias" || q.startsWith("fcalias name "))
    return (
      Object.values(s.aliases)
        .filter(
          (a) =>
            (vsan === undefined || a.vsan === vsan) &&
            (!aliasMember ||
              a.members.includes("pwwn " + aliasMember[1].toLowerCase())) &&
            (!q.startsWith("fcalias name ") || a.name === q.slice(13)),
        )
        .map(
          (a) =>
            `fcalias name ${a.name} vsan ${a.vsan}\n${a.members.map((m) => `  member ${m}`).join("\n")}`,
        )
        .join("\n\n") || "No fcalias configured."
    );
  if (q === "device-alias database")
    return (
      Object.entries(s.deviceAliases)
        .map(([name, wwn]) => `device-alias name ${name} pwwn ${wwn}`)
        .join("\n") +
      `\n\nTotal number of entries: ${Object.keys(s.deviceAliases).length}`
    );
  if (q === "device-alias pending")
    return (
      Object.entries(s.pendingAliases)
        .map(([name, wwn]) =>
          wwn
            ? `device-alias name ${name} pwwn ${wwn}`
            : `no device-alias name ${name}`,
        )
        .join("\n") || "No pending changes."
    );
  if (q === "device-alias status")
    return `Device-alias mode: basic\nDevice-alias distribution: enabled\nDatabase entries: ${Object.keys(s.deviceAliases).length}\nPending changes: ${Object.keys(s.pendingAliases).length}`;
  if (q === "running-config") return runningConfig(s);
  if (q === "startup-config")
    return s.saved
      ? runningConfig(s.saved).replace(
          "show running-config",
          "show startup-config",
        )
      : "Startup configuration is empty.";
  const config = raw.match(/^(running-config|startup-config) (.+)$/);
  if (config) {
    const source = config[1] === "running-config" ? s : s.saved;
    if (!source) return "Startup configuration is empty.";
    const section = config[2].replace(
      /^interface port-channel(\d+)$/,
      "interface port-channel $1",
    );
    const filter = section.match(
      /^(zone|zoneset|fcalias|fcdomain) vsan (\d+)$/,
    );
    const int = section.match(/^interface (fc\S+|port-channel \d+|mgmt0)$/);
    const sections = [
      "interface",
      "zone",
      "zoneset",
      "vsan",
      "fcdomain",
      "device-alias",
      "fcalias",
      "port-monitor",
      "aaa",
      "tacacs-server",
      "radius-server",
      "snmp-server",
      "line",
      "system",
      "logging",
      "ntp",
      "event manager",
      "feature",
      "ip",
      "username",
    ];
    if (!filter && !int && !sections.includes(section)) return null;
    const ids = int?.[1].startsWith("fc") ? resolvePorts(source, int[1]) : null;
    if (int?.[1].startsWith("fc") && !ids) return "% Invalid interface range.";
    return (
      selectSections(runningConfig(source).split("\n"), (line) => {
        if (line.startsWith(" ")) return false;
        if (filter)
          return (
            line.startsWith(filter[1] + " ") &&
            line.endsWith(" vsan " + filter[2])
          );
        if (ids)
          return line.startsWith("interface ") && ids.includes(line.slice(10));
        if (int) return line === section;
        return line.replace(/^no /, "").startsWith(section + " ");
      }).join("\n") || `! No non-default configuration for ${section}`
    );
  }
  if (q === "feature")
    return table(
      ["Feature Name", "Instance", "State"],
      [
        "http-server",
        "tacacs+",
        "fcip",
        "npiv",
        "npv",
        "fport-channel-trunk",
        "telnet",
        "ssh",
        "analytics",
        "fabric-binding",
      ].map((f) => [
        f,
        1,
        s.features.includes(f) || f === "ssh" ? "enabled" : "disabled",
      ]),
      [26, 12, 12],
    );
  if (
    q === "logging logfile" ||
    q === "logging" ||
    /^logging (?:logfile )?last \d+$/.test(q)
  )
    return (
      s.logs.slice(-Number(q.match(/last (\d+)/)?.[1] ?? 100)).join("\n") ||
      "Log is empty."
    );
  const channelInfo = q.match(
    /^port-channel (?:database|summary)(?: interface)? (?:port-channel\s*)?(\d+)$/,
  );
  if (channelInfo)
    return show(s, "show interface port-channel " + channelInfo[1]);
  if (
    q === "port-channel summary" ||
    q === "port-channel database" ||
    q === "port-channel usage"
  ) {
    const ids = [
      ...new Set(
        [
          ...Object.keys(s.baseline.portChannels).map(Number),
          ...ports.map((p) => p.portChannel),
        ].filter((x): x is number => x !== null),
      ),
    ];
    return `Flags: U - Up, D - Down, P - Up in port-channel\n\n${table(
      ["Group", "Port-channel", "Protocol", "Ports"],
      ids.map((id) => [
        id,
        `port-channel${id}(${ports.some((p) => p.portChannel === id && isUp(s, p)) ? "SU" : "SD"})`,
        s.baseline.sections["interface port-channel " + id]?.channel ===
        "channel mode active"
          ? "ACTIVE"
          : "NONE",
        ports
          .filter((p) => p.portChannel === id)
          .map((p) => `${p.id}(${isUp(s, p) ? "P" : "D"})`)
          .join(" "),
      ]),
      [8, 23, 12, 40],
    )}`;
  }
  if (q === "processes cpu" || q === "system resources")
    return "Load average: 1 minute: 0.08   5 minutes: 0.05   15 minutes: 0.03\nProcesses: 326 total, 1 running\nCPU states: 2.1% user, 1.3% kernel, 96.6% idle\nMemory usage: 16384000K total, 4259840K used, 12124160K free\n\n PID  Runtime(ms)  Invoked  uSecs  1Sec   Process\n 321       10524     2048   5138  0.0%   fcdomain\n 482        8242     1642   5019  0.1%   zone";
  if (q === "processes memory")
    return "Memory usage: 16384000K total, 4259840K used, 12124160K free\n\nPID    MemAlloc    MemUsed    Process\n321    10485760    8388608    fcdomain\n482     8388608    6291456    zone";
  if (q === "users" || q === "user-account")
    return s.users
      .map(
        (u) =>
          `user: ${u}\n  roles: ${s.baseline.global["username " + u]?.split(" role ")[1] ?? "network-admin"}\n  account status: active (local simulator)`,
      )
      .join("\n\n");
  if (q === "ntp peers" || q === "ntp peer-status")
    return table(
      ["Peer", "Type", "Status"],
      s.ntpServers.map((n) => [
        n,
        s.baseline.global["ntp server " + n] ? "preferred" : "configured",
        "simulated",
      ]),
      [28, 16, 14],
    );
  if (q === "snmp")
    return `Location: ${s.snmpLocation}\nContact: ${s.snmpContact || "(not configured)"}\nSNMP agent: enabled (simulated)`;
  if (q === "license usage")
    return table(
      ["Feature", "Ins", "Lic", "Status", "Expiry Date"],
      [
        ["ENTERPRISE_PKG", "Yes", "-", "In use", "Never"],
        ["PORT_ACTIVATION_PKG", "Yes", "-", "In use", "Never"],
      ],
      [26, 5, 5, 16, 16],
    );
  if (q === "cores") return "No cores found.";
  if (q === "tech-support")
    return [
      show(s, "show version"),
      show(s, "show module"),
      show(s, "show interface brief"),
      show(s, "show zone status"),
      show(s, "show logging last 20"),
    ].join("\n\n");
  if (q === "lab")
    return `MDS Lab · ${s.model} · local simulation\nPhysical network I/O: disabled\nActive faults: ${s.faults.length}\n${s.faults.map((f) => `  ${f.port.padEnd(10)} ${f.id}`).join("\n") || "  none"}\n\nFaults: link-down | sfp-missing | crc-errors | credit-starvation | vsan-mismatch | zoning-block\nInject: lab fault <id> interface <fcX/Y>\nRecover: clear lab faults\n\nSupported workflows: interface, VSAN, basic/enhanced zoning, device-alias,\nFLOGI / FCNS, FSPF, port-channel, checkpoints and rollback.\nHardware, traffic, HA and remote connectivity are simulated.`;
  return null;
}
