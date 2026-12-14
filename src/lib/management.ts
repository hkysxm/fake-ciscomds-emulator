import { context } from "./model";
import type { SwitchState, Session } from "./model";
import { table } from "./table";

export const validIp = (address: string) =>
  /^(?:\d{1,3}\.){3}\d{1,3}$/.test(address) &&
  address.split(".").every((part) => Number(part) <= 255);

export function management(s: SwitchState, session: Session, raw: string) {
  const ok = (output = "") => ({ output, error: false });
  const fail = (output: string) => ({ output: "% " + output, error: true });
  const changed = () => {
    s.revision++;
    return ok();
  };
  const c = context(session);
  const { global, sections } = s.baseline;
  const mgmt = sections["interface mgmt0"];
  const status = mgmt?.shutdown ? "administratively down" : "up";
  const ip = s.mgmtIp || "unassigned";

  const terminal = raw.match(/^terminal (length|width) (\d+)$/);
  if (terminal) {
    const value = Number(terminal[2]);
    if (terminal[1] === "length") {
      if (value > 511) return fail("Terminal length must be 0-511.");
      session.length = value;
    } else {
      if (value < 24 || value > 511)
        return fail("Terminal width must be 24-511.");
      session.width = value;
    }
    return ok();
  }
  if (/^(?:no )?terminal (?:no )?monitor$/.test(raw)) {
    session.monitor = raw === "terminal monitor";
    return ok();
  }
  if (raw === "show terminal")
    return ok(
      `Length: ${session.length ?? 24} lines, Width: ${session.width ?? 80} columns\nMonitor is ${session.monitor ? "on" : "off"} (local session)`,
    );
  if (raw === "show cli history" || raw === "show history")
    return ok(
      session.history
        .map(
          (line, i) =>
            `${i + 1}  ${line.replace(/(password|tacacs-server key|snmp-server community) .*/i, "$1 ********")}`,
        )
        .join("\n"),
    );
  if (raw === "clear cli history") {
    session.history = [];
    return ok("CLI history cleared.");
  }
  if (
    raw === "show logging server" ||
    raw === "show logging level" ||
    raw === "show aaa groups" ||
    raw === "show aaa authentication" ||
    raw === "show aaa authorization" ||
    raw === "show aaa accounting" ||
    raw === "show radius-server" ||
    raw === "show snmp host" ||
    raw === "show ntp servers" ||
    raw === "show ip name-server"
  ) {
    if (raw === "show ntp servers")
      return ok(
        s.ntpServers
          .map((n) => global["ntp server " + n] ?? "ntp server " + n)
          .join("\n") || "No NTP servers configured.",
      );
    if (raw === "show aaa groups")
      return ok(
        Object.entries(sections)
          .filter(([h]) => h.startsWith("aaa group server "))
          .flatMap(([h, entries]) => [
            h,
            ...Object.values(entries).map((v) => "  " + v),
          ])
          .join("\n") || "No AAA groups configured.",
      );
    const prefix = raw.slice(5).replace(/^snmp /, "snmp-server ") + " ";
    return ok(
      Object.values(global)
        .filter((line) => line.startsWith(prefix))
        .join("\n") || "No configuration.",
    );
  }
  if (/^show (?:ip )?interface mgmt0(?: vrf management)?$/.test(raw))
    return ok(
      [
        `mgmt0 is ${status}`,
        "  Hardware: Ethernet, address: 000d.ec97.1000",
        mgmt?.description && "  " + mgmt.description,
        `  Internet Address is ${ip}`,
        "  MTU 1500 bytes, BW 1000000 Kbit",
        "  Full-duplex, 1000 Mb/s",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  if (/^show ip interface brief(?: vrf (?:management|all))?$/.test(raw))
    return ok(
      table(
        ["Interface", "IP Address", "Status"],
        [["mgmt0", ip, status]],
        [16, 24, 22],
      ),
    );
  if (/^show ip route(?: vrf (?:management|all))?$/.test(raw)) {
    const routes = ['IP Route Table for VRF "management"'];
    if (!mgmt?.shutdown && s.mgmtIp) {
      if (s.gateway)
        routes.push(
          "0.0.0.0/0, ubest/mbest: 1/0",
          `  *via ${s.gateway}, mgmt0, [1/0], static`,
        );
      routes.push(`${ip}, directly connected, mgmt0`);
    }
    return ok(
      routes.length > 1 ? routes.join("\n") : routes[0] + "\nNo active routes.",
    );
  }
  if (/^show ip arp(?: vrf (?:management|all))?$/.test(raw)) {
    const rows =
      s.gateway && s.mgmtIp && !mgmt?.shutdown
        ? [[s.gateway, "0000.5e00.0101", "mgmt0", "simulated"]]
        : [];
    return ok(
      table(
        ["Address", "MAC Address", "Interface", "State"],
        rows,
        [18, 18, 12, 12],
      ),
    );
  }
  if (raw === "show hosts") {
    const dns = Object.values(global).filter((l) =>
      /^ip (?:name-server|domain-name) /.test(l),
    );
    return ok(
      [global["ip domain-lookup"] ?? "ip domain-lookup", ...dns].join("\n"),
    );
  }
  if (c.mode === "exec") return null;
  if (c.mode === "interface" && c.key === "mgmt0") {
    if (raw === "no ip address") {
      s.mgmtIp = "";
      return changed();
    }
    if (/^(?:no )?shutdown$|^description .+$|^no description$/.test(raw)) {
      const section = (sections["interface mgmt0"] ??= {});
      const key =
        raw.endsWith("shutdown") && !raw.startsWith("description")
          ? "shutdown"
          : "description";
      if (raw.startsWith("no ")) delete section[key];
      else section[key] = raw;
      return changed();
    }
  }
  if (raw === "no ip default-gateway") {
    s.gateway = "";
    return changed();
  }
  if (raw === "no snmp-server location" || raw === "no snmp-server contact") {
    if (raw.endsWith("location")) s.snmpLocation = "";
    else s.snmpContact = "";
    return changed();
  }
  const no = raw.startsWith("no "),
    cmd = no ? raw.slice(3) : raw;
  const domain = cmd.match(/^ip domain-name(?: (\S+))?$/);
  if (domain) {
    if (no) delete global["ip domain-name"];
    else if (
      !domain[1] ||
      !domain[1]
        .split(".")
        .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    )
      return fail("Invalid domain name.");
    else global["ip domain-name"] = cmd;
    return changed();
  }
  const dns = cmd.match(/^ip name-server (.+)$/);
  if (dns) {
    const servers = dns[1].split(" ");
    if (!servers.every(validIp)) return fail("Invalid name server address.");
    for (const address of servers) {
      const key = "ip name-server " + address;
      if (no) delete global[key];
      else global[key] = key;
    }
    return changed();
  }
  const server = cmd.match(
    /^(radius-server host|snmp-server host) (\S+)(?: (traps|informs) version (2c|3) ([\w.-]+))?$/,
  );
  if (server) {
    const [, kind, address, notification] = server;
    if (
      !validIp(address) ||
      (!no && (kind === "snmp-server host") !== !!notification)
    )
      return fail("Invalid host or notification settings.");
    const key = kind + " " + address;
    if (no) delete global[key];
    else global[key] = cmd;
    return changed();
  }
  return null;
}
