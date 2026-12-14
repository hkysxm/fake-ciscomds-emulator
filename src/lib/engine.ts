import { executeBaseline } from "./baseline";
import { configureZoning, wwnPattern } from "./zoning";
import { canCommunicate } from "./connectivity";
import { executeSan } from "./san";
import type { Context, Session, SwitchState } from "./model";
import {
  createSwitch,
  resolvePorts,
  FAULTS,
  context,
  fcid,
  hasFault,
  isUp,
  operationalMode,
  snapshot,
  toggleFault,
} from "./model";
import { expandCommand, matchesFor, suggestions } from "./catalog";
import { show, selectSections } from "./show";
import { configFiles } from "./config-files";
import { management, validIp } from "./management";
export type Result = {
  state: SwitchState;
  session: Session;
  output: string;
  error: boolean;
  clear?: boolean;
};
const validName = (s: string) => /^[a-zA-Z][\w.-]{0,63}$/.test(s);
const validVsan = (v: number) =>
  Number.isInteger(v) && v >= 1 && v <= 4093 && v !== 4079;
export { resolvePorts } from "./model";
function resolveVsanList(text: string): number[] | null {
  const ids: number[] = [];
  if (text === "all")
    return Array.from({ length: 4093 }, (_, i) => i + 1).filter(
      (v) => v !== 4079,
    );
  if (text === "none") return [];
  for (const part of text.split(",")) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return null;
    const start = Number(m[1]),
      end = Number(m[2] ?? m[1]);
    if (
      !validVsan(start) ||
      !validVsan(end) ||
      end < start ||
      end - start > 4093
    )
      return null;
    for (let i = start; i <= end; i++) if (validVsan(i)) ids.push(i);
  }
  return [...new Set(ids)].sort((a, b) => a - b);
}
export function execute(
  original: SwitchState,
  originalSession: Session,
  input: string,
): Result {
  let s = structuredClone(original);
  const session = structuredClone(originalSession);
  const done = (output = "", error = false): Result => ({
    state: s,
    session,
    output:
      session.monitor && s.logs.length > original.logs.length
        ? [output, ...s.logs.slice(original.logs.length)]
            .filter(Boolean)
            .join("\n")
        : output,
    error,
  });
  const fail = (message: string) => done(`% ${message}`, true);
  const push = (ctx: Context) => {
    session.stack = [{ mode: "exec" }, { mode: "config" }, ctx];
  };
  let raw = input.trim();
  if (!raw) return done();
  // Split command separators only outside quoted strings.
  const commands = raw.match(/(?:[^;"']|"[^"]*"|'[^']*')+/g) ?? [];
  if (commands.length > 1) {
    let result = done();
    const output: string[] = [];
    for (const command of commands) {
      result = execute(result.state, result.session, command);
      if (result.output) output.push(result.output);
      if (result.error) break;
    }
    return { ...result, output: output.join("\n") };
  }
  if (raw.startsWith("!")) return done();
  session.history = [...session.history, raw].slice(-200);
  if (raw.endsWith("?")) {
    const base = raw.slice(0, -1).trim();
    const expanded = expandCommand(base).command;
    const matches = matchesFor(expanded, session);
    return done(
      matches.length
        ? matches.map((c) => `  ${c}`).join("\n")
        : "% No matching command in this mode.",
    );
  }
  if (raw === "clear" || raw === "cls") return { ...done(), clear: true };
  if (raw.startsWith("lab san ")) {
    const result = executeSan(s, raw);
    return done(result.output, result.error);
  }
  let pipeIndex = -1,
    quoted = false;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '"') quoted = !quoted;
    if (raw[i] === "|" && !quoted) {
      pipeIndex = i;
      break;
    }
  }
  if (pipeIndex >= 0) {
    const command = raw.slice(0, pipeIndex).trim();
    if (!/^sh(?:ow)?\b/i.test(command))
      return fail("Output filters are only available for show commands.");
    const result = execute(s, originalSession, command);
    result.session.history = session.history;
    if (result.error) return result;
    const pipes = raw
      .slice(pipeIndex + 1)
      .split(
        /\|(?=\s*(?:include|inc|i|exclude|exc|begin|beg|count|section|head|last|no-more)(?:\s|$))/,
      )
      .map((p) => p.trim());
    for (const pipe of pipes) {
      const m = pipe.match(
        /^(include|inc|i|exclude|exc|begin|beg|count|section|head|last|no-more)(?:\s+(.+))?$/,
      );
      if (!m)
        return fail(
          "Invalid output filter. Use include, exclude, begin, count, section, head, last or no-more.",
        );
      try {
        const regex = new RegExp(m[2] ?? ".*", "i");
        const lines = result.output.split("\n");
        if (m[1] === "section")
          result.output = selectSections(lines, (line) =>
            regex.test(line),
          ).join("\n");
        if (m[1] === "head" || m[1] === "last") {
          const n = m[2] ?? "10";
          if (!/^\d+$/.test(n) || Number(n) < 1)
            return fail("Expected a positive line count.");
          result.output = (
            m[1] === "head" ? lines.slice(0, +n) : lines.slice(-Number(n))
          ).join("\n");
        }
        if (m[1] === "no-more" && m[2])
          return fail("Unexpected filter argument.");
        if (["include", "inc", "i"].includes(m[1]))
          result.output = lines.filter((l) => regex.test(l)).join("\n");
        if (["exclude", "exc"].includes(m[1]))
          result.output = lines.filter((l) => !regex.test(l)).join("\n");
        if (["begin", "beg"].includes(m[1])) {
          const i = lines.findIndex((l) => regex.test(l));
          result.output = i < 0 ? "" : lines.slice(i).join("\n");
        }
        if (m[1] === "count")
          result.output = `Count: ${lines.filter((l) => regex.test(l)).length} lines`;
      } catch {
        return fail("Invalid regular expression.");
      }
    }
    return result;
  }
  const expanded = expandCommand(raw);
  if (expanded.error) return done(expanded.error, true);
  raw = expanded.command;
  if (/^show san(?: |$)/.test(raw)) {
    const result = executeSan(s, raw);
    return done(result.output, result.error);
  }
  const current = context(session);
  const files = configFiles(s, session, raw);
  if (files) return done(files.output, files.error);
  const managed = management(s, session, raw);
  if (managed) return done(managed.output, managed.error);
  if (raw === "help")
    return done(
      "Use ? for available commands. Use <command> ? for context help.\nTab: complete  ↑/↓: history  Ctrl+C: cancel  Ctrl+L: clear  Ctrl+Z: end\n\n" +
        suggestions(session)
          .map((c) => `  ${c}`)
          .join("\n"),
    );
  if (
    current.mode !== "exec" ||
    /^(?:clear zone lock|copy active-zoneset) /.test(raw)
  ) {
    const zoning = configureZoning(s, session, raw);
    if (zoning) return done(zoning.output, zoning.error);
  }
  const baselineResult = executeBaseline(s, session, raw);
  if (baselineResult) return done(baselineResult.output, baselineResult.error);
  if (raw.startsWith("show ")) {
    const result = show(s, raw);
    return result === null
      ? fail(
          `Invalid or unsupported command: ${raw}. Type ? for available commands.`,
        )
      : done(result, result.startsWith("% "));
  }
  if (raw === "exit") {
    if (session.stack.length > 1) session.stack.pop();
    return done();
  }
  if (raw === "end") {
    session.stack = [{ mode: "exec" }];
    return done();
  }
  if (raw === "configure terminal") {
    session.stack = [{ mode: "exec" }, { mode: "config" }];
    return done("Enter configuration commands, one per line. End with CNTL/Z.");
  }
  if (
    raw === "copy running-config startup-config" ||
    raw === "write memory" ||
    raw === "wr"
  ) {
    s.saved = snapshot(s);
    return done(
      "[########################################] 100%\nCopy complete, now saving to disk (please wait)...\nCopy complete.",
    );
  }
  if (raw === "write erase") {
    s.saved = null;
    return done(
      "Startup configuration erased. Running configuration is unchanged until reload.",
    );
  }
  if (raw === "reload") {
    const erased = !s.saved;
    if (!s.saved) {
      const fresh = createSwitch(s.model);
      fresh.vsans = { 1: fresh.vsans[1] };
      fresh.zones = {};
      fresh.zoneSets = {};
      fresh.activeZoneSets = {};
      fresh.deviceAliases = {};
      fresh.features = [];
      fresh.mgmtIp = "";
      fresh.gateway = "";
      for (const p of Object.values(fresh.ports))
        Object.assign(p, {
          description: "",
          vsan: 1,
          adminDown: true,
          mode: "F",
          trunk: false,
        });
      Object.assign(s, snapshot(fresh));
    } else Object.assign(s, structuredClone(s.saved));
    session.stack = [{ mode: "exec" }];
    s.pendingAliases = {};
    s.pendingZones = {};
    const message = erased
      ? "No startup configuration. Loaded factory defaults."
      : "Startup configuration restored.";
    s.logs.push("%SYSTEM-5-RELOAD: " + message);
    return done(
      `Reloading simulated switch...\n${message} Physical faults remain injected.`,
    );
  }
  if (raw === "clear logging logfile" || raw === "clear logging") {
    s.logs = [];
    return done("Log cleared.");
  }
  if (raw === "clear lab faults") {
    s.faults
      .filter((f) => f.id === "crc-errors")
      .forEach((f) => {
        s.ports[f.port].crc += 427;
      });
    s.faults = [];
    s.logs.push("%LAB-5-RECOVERY: All injected faults cleared");
    return done(
      "All injected faults cleared. Historical counters are retained.",
    );
  }
  const clearZones = raw.match(/^clear zone database vsan (\d+)$/);
  if (clearZones) {
    const vsan = Number(clearZones[1]);
    if (!s.vsans[vsan]) return fail("VSAN does not exist.");
    if (s.pendingZones[vsan])
      return fail("Commit or discard the pending zoning session first.");
    if (s.activeZoneSets[vsan])
      return fail(
        "Deactivate the active zoneset before clearing the zoning database.",
      );
    for (const db of [s.zones, s.zoneSets, s.aliases])
      Object.keys(db)
        .filter((k) => k.startsWith(`${vsan}:`))
        .forEach((k) => delete db[k]);
    return done(`Zoning database cleared for VSAN ${vsan}.`);
  }
  const fault = raw.match(/^lab fault (\S+) interface (fc\d+\/\d+)$/);
  if (fault) {
    const f = FAULTS.find((f) => f.id === fault[1]);
    if (!f) return fail("Unknown fault. Use show lab.");
    if (!s.ports[fault[2]]) return fail("Interface does not exist.");
    s = toggleFault(s, f.id, fault[2]);
    return done(
      `${f.id} ${hasFault(s, f.id, fault[2]) ? "injected on" : "cleared on"} ${fault[2]}.`,
    );
  }
  const clearCounters = raw.match(
    /^clear (?:counters(?: interface (.+))?|interface (.+) counters)$/,
  );
  if (clearCounters) {
    const list = clearCounters[1] || clearCounters[2];
    const ids = list ? resolvePorts(s, list) : Object.keys(s.ports);
    if (!ids) return fail("Invalid interface range.");
    ids.forEach((id) => {
      s.ports[id].rx = 0;
      s.ports[id].tx = 0;
      s.ports[id].crc = 0;
    });
    return done(
      `Interface counters cleared.${s.faults.some((f) => f.id === "crc-errors") ? "\nActive physical faults continue to generate errors." : ""}`,
    );
  }
  if (/^(?:ping|traceroute) /.test(raw)) {
    const target = raw.split(" ")[1];
    if (!validIp(target)) return fail("Enter a valid IPv4 address.");
    const reachable =
      target === "127.0.0.1" ||
      (!!s.mgmtIp &&
        !s.baseline.sections["interface mgmt0"]?.shutdown &&
        [s.mgmtIp.split("/")[0], s.gateway].includes(target));
    return done(
      raw.startsWith("ping")
        ? `PING ${target} (simulated)\n${reachable ? Array.from({ length: 5 }, (_, i) => `64 bytes from ${target}: icmp_seq=${i} ttl=64 time=0.4 ms`).join("\n") : "Request timed out. No route to the simulated destination."}\n\n--- ${target} ping statistics ---\n5 packets transmitted, ${reachable ? 5 : 0} received, ${reachable ? 0 : 100}% packet loss`
        : `traceroute to ${target} (simulated)\n 1  ${s.gateway}  0.4 ms\n${reachable ? ` 2  ${target}  0.6 ms` : " 2  * * * (outside simulated topology)"}`,
    );
  }
  const ping = raw.match(
    /^(?:fcping|fctrace) (?:pwwn (\S+)|fcid (0x[\da-f]{6})|device-alias ([\w.-]+)) vsan (\d+)(?: count (\d+))?$/i,
  );
  if (ping) {
    const v = Number(ping[4]),
      count = Number(ping[5] ?? 5);
    const target = ping[3] ? s.deviceAliases[ping[3]] : ping[1];
    if (ping[3] && !Object.hasOwn(s.deviceAliases, ping[3]))
      return fail("Device-alias does not exist.");
    if (!s.vsans[v]) return fail(`VSAN ${v} does not exist.`);
    if (count < 1 || count > 100) return fail("Count must be 1-100.");
    if (ping[1] && !wwnPattern.test(ping[1])) return fail("Invalid pWWN.");
    const dest = Object.values(s.ports).find(
      (p) =>
        p.vsan === v &&
        (target
          ? p.wwn === target.toLowerCase()
          : fcid(s, p) === ping[2].toLowerCase()),
    );
    const source = Object.values(s.ports).find(
      (p) => p.vsan === v && p.role === "Initiator",
    );
    const up =
      !!dest &&
      !!source &&
      operationalMode(dest) === "F" &&
      operationalMode(source) === "F" &&
      isUp(s, dest) &&
      isUp(s, source);
    const blocked =
      !!dest &&
      !!source &&
      (hasFault(s, "zoning-block", dest.id) ||
        hasFault(s, "zoning-block", source.id) ||
        !canCommunicate(s, source.wwn, dest.wwn, v));
    if (raw.startsWith("fctrace ")) {
      if (ping[5]) return fail("Count applies to fcping only.");
      const heading = `FCTRACE VSAN ${v} to ${target ?? ping[2]} (simulated local path)`;
      if (!up)
        return done(
          heading + "\nDestination unreachable: no active FLOGI / link down.",
        );
      if (blocked)
        return done(
          heading + "\nDestination unreachable: zoning access denied.",
        );
      return done(
        [
          heading,
          `Source ${source.wwn} (${fcid(s, source)})`,
          `  1  ${s.hostname}  ${source.id} -> ${dest.id}  Domain ${s.vsans[v].domain}`,
          `Destination ${dest.wwn} (${fcid(s, dest)})`,
        ].join("\n"),
      );
    }
    const success = up && !blocked;
    return done(
      `FCPING ${target ?? ping[2]} VSAN ${v} (simulated endpoint test)\n${success ? "!".repeat(count) : ".".repeat(count)}\n${count} frames sent, ${success ? count : 0} frames received\n${success ? "Round-trip min/avg/max = 0.1/0.2/0.3 ms" : !up ? "Destination unreachable: no active FLOGI / link down." : "Destination unreachable: zoning access denied."}`,
    );
  }
  if (current.mode === "exec")
    return fail(
      `Invalid command in EXEC mode: ${raw}. Type ? for available commands.`,
    );
  const configChanged = (output = "") => {
    s.revision++;
    return done(output);
  };
  const defaults = raw.match(/^default interface (.+)$/i);
  if (defaults) {
    const ids = resolvePorts(s, defaults[1]);
    if (!ids) return fail("Invalid interface or range.");
    for (const id of ids) delete s.baseline.sections[`interface ${id}`];
    for (const id of ids)
      Object.assign(s.ports[id], {
        description: "",
        overrides: [],
        mode: (s.baseline.global["system default switchport mode"]
          ?.split(" ")
          .at(-1) ?? "F") as "F" | "E" | "auto",
        speed: 32,
        speedAuto: false,
        bbCredit: 16,
        beacon: false,
        linkTraps: true,
        adminDown:
          s.baseline.global["system default switchport shutdown"] ===
          "system default switchport shutdown",
        vsan: 1,
        trunk: /(?:on|auto)$/.test(
          s.baseline.global["system default switchport trunk mode"] ?? "",
        ),
        allowedVsans: [1, 10, 20],
        portChannel: null,
      });
    return configChanged();
  }
  function makeChannel(key: string, first?: SwitchState["ports"][string]) {
    const base = first ?? createSwitch(s.model).ports["fc1/3"];
    return {
      ...structuredClone(base),
      id: "port-channel " + key,
      portChannel: null,
      description: "",
      connected: false,
      rx: 0,
      tx: 0,
      crc: 0,
    };
  }
  const removeChannel = raw.match(/^no interface port-channel\s*(\d+)$/);
  if (removeChannel) {
    const id = String(Number(removeChannel[1]));
    const members = Object.values(s.ports).filter((p) => p.portChannel === +id);
    if (!s.baseline.portChannels[id] && !members.length)
      return fail("Port-channel does not exist.");
    for (const p of members) p.portChannel = null;
    delete s.baseline.portChannels[id];
    delete s.baseline.sections["interface port-channel " + id];
    if (current.mode === "port-channel" && current.key === id)
      session.stack.pop();
    return configChanged();
  }
  const int = raw.match(/^interface (?:range )?(.+)$/i);
  if (int) {
    if (int[1] === "mgmt0") {
      push({ mode: "interface", key: "mgmt0" });
      return done();
    }
    const pc = int[1].match(/^port-channel\s*(\d+)$/);
    if (pc) {
      if (Number(pc[1]) < 1 || Number(pc[1]) > 256)
        return fail("Port-channel ID must be 1-256.");
      const key = String(Number(pc[1]));
      const first = Object.values(s.ports).find((p) => p.portChannel === +key);
      s.baseline.portChannels[key] ??= makeChannel(key, first);
      push({ mode: "port-channel", key });
      return done();
    }
    const ids = resolvePorts(s, int[1]);
    if (!ids) return fail("Invalid interface or range.");
    push({ mode: "interface", key: ids.join(",") });
    return done();
  }
  if (raw === "vsan database") {
    push({ mode: "vsan" });
    return done();
  }
  if (raw === "device-alias database") {
    push({ mode: "device-alias" });
    return done();
  }
  if (raw === "device-alias commit") {
    for (const [name, wwn] of Object.entries(s.pendingAliases)) {
      if (wwn) s.deviceAliases[name] = wwn;
      else delete s.deviceAliases[name];
    }
    s.pendingAliases = {};
    return configChanged("Device-alias database commit completed.");
  }
  if (raw === "device-alias abort") {
    s.pendingAliases = {};
    return done("Pending changes discarded.");
  }
  const host = raw.match(/^(?:hostname|switchname) (\S+)$/);
  if (host) {
    if (!validName(host[1]))
      return fail("Invalid hostname (1-64 characters, start with a letter).");
    s.hostname = host[1];
    return configChanged();
  }
  const feature = raw.match(/^(no )?feature (\S+)$/);
  if (feature) {
    if (
      ![
        "http-server",
        "tacacs+",
        "fcip",
        "npiv",
        "fport-channel-trunk",
        "ssh",
        "telnet",
        "npv",
        "analytics",
        "fabric-binding",
      ].includes(feature[2])
    )
      return fail("Unsupported feature.");
    s.features = s.features.filter((f) => f !== feature[2]);
    if (!feature[1]) s.features.push(feature[2]);
    return configChanged();
  }
  const defaultZone = raw.match(/^zone default-zone (permit|deny) vsan (\d+)$/);
  if (defaultZone) {
    const v = s.vsans[Number(defaultZone[2])];
    if (!v) return fail("VSAN does not exist.");
    v.defaultZone = defaultZone[1] as "permit" | "deny";
    return configChanged();
  }
  const resetDomain = raw.match(/^no fcdomain (priority|domain) vsan (\d+)$/);
  if (resetDomain) {
    const v = s.vsans[Number(resetDomain[2])];
    if (!v) return fail("VSAN does not exist.");
    if (resetDomain[1] === "priority") v.priority = s.fcdomainPriority;
    else {
      v.domain = s.model === "9710" ? 1 : 2;
      delete v.domainMode;
    }
    return configChanged();
  }
  const domain = raw.match(
    /^fcdomain domain (\d+) (?:static|preferred) vsan (\d+)$/,
  );
  if (domain) {
    const v = s.vsans[Number(domain[2])];
    if (!v) return fail("VSAN does not exist.");
    const n = Number(domain[1]);
    if (n < 1 || n > 239) return fail("Domain ID must be 1-239.");
    v.domain = n;
    v.domainMode = raw.includes(" preferred ") ? "preferred" : "static";
    return configChanged();
  }
  const priority = raw.match(/^fcdomain priority (\d+)(?: vsan (\d+))?$/);
  if (priority) {
    const n = Number(priority[1]);
    if (n < 1 || n > 254) return fail("Priority must be 1-254.");
    if (priority[2] && !s.vsans[Number(priority[2])])
      return fail("VSAN does not exist.");
    if (priority[2]) s.vsans[Number(priority[2])].priority = n;
    else {
      s.fcdomainPriority = n;
      Object.values(s.vsans).forEach((v) => {
        v.priority = n;
      });
    }
    return configChanged();
  }
  const restart = raw.match(/^fcdomain restart(?: disruptive)? vsan (\d+)$/);
  if (restart) {
    if (!s.vsans[Number(restart[1])]) return fail("VSAN does not exist.");
    s.logs.push(`%FCDOMAIN-5-RESTART: Domain restarted in VSAN ${restart[1]}`);
    return done("Fcdomain restarted (simulated).");
  }
  const gateway = raw.match(/^ip default-gateway (\S+)$/);
  if (gateway) {
    if (!validIp(gateway[1])) return fail("Invalid IPv4 address.");
    s.gateway = gateway[1];
    return configChanged();
  }
  const snmp = raw.match(/^snmp-server (location|contact) (.+)$/);
  if (snmp) {
    if (snmp[1] === "location") s.snmpLocation = snmp[2];
    else s.snmpContact = snmp[2];
    return configChanged();
  }
  if (current.mode === "interface" || current.mode === "port-channel") {
    if (current.key === "mgmt0") {
      const dotted = raw.match(/^ip address (\S+) (\S+)$/);
      if (dotted) {
        if (!validIp(dotted[1]) || !validIp(dotted[2]))
          return fail("Invalid IPv4 address or netmask.");
        const bits = dotted[2]
          .split(".")
          .map((x) => Number(x).toString(2).padStart(8, "0"))
          .join("");
        if (!/^1*0*$/.test(bits)) return fail("Netmask must be contiguous.");
        s.mgmtIp = `${dotted[1]}/${bits.replace(/0/g, "").length}`;
        return configChanged();
      }
      const ip = raw.match(/^ip address (\S+)$/);
      if (ip) {
        const [addr, prefix] = ip[1].split("/");
        if (!validIp(addr) || !/^\d+$/.test(prefix) || Number(prefix) > 32)
          return fail("Invalid IPv4 address/prefix.");
        s.mgmtIp = ip[1];
        return configChanged();
      }

      return fail(
        "Use ip address <address/prefix>, ip address <address> <mask>, shutdown or no shutdown.",
      );
    }
    const ids =
      current.mode === "port-channel"
        ? [
            "pc:" + current.key,
            ...Object.values(s.ports)
              .filter((p) => p.portChannel === Number(current.key))
              .map((p) => p.id),
          ]
        : (current.key ?? "").split(",");
    const port = (id: string) =>
      id.startsWith("pc:") ? s.baseline.portChannels[id.slice(3)] : s.ports[id];
    const apply = (fn: (id: string) => void) => {
      ids.forEach(fn);
      return configChanged();
    };
    if (
      /^(?:no )?channel mode (active|on)$/.test(raw) &&
      current.mode === "port-channel"
    ) {
      const key = `interface port-channel ${current.key}`;
      s.baseline.sections[key] ??= {};
      s.baseline.sections[key].channel = raw;
      return configChanged();
    }
    if (/^(?:no )?switchport rate-mode dedicated$/.test(raw)) {
      for (const id of ids) {
        const key = `interface ${port(id).id}`;
        s.baseline.sections[key] ??= {};
        if (raw.startsWith("no ")) delete s.baseline.sections[key].rate;
        else s.baseline.sections[key].rate = raw;
      }
      return configChanged();
    }
    const credit = raw.match(/^switchport fcrxbbcredit (\d+)$/);
    if (credit) {
      const n = Number(credit[1]);
      if (n < 1 || n > 500) return fail("Lab receive BB Credit range: 1-500.");
      return apply((id) => {
        port(id).bbCredit = n;
      });
    }
    if (raw === "no switchport fcrxbbcredit")
      return apply((id) => {
        port(id).bbCredit = 16;
      });
    if (raw === "beacon" || raw === "no beacon")
      return apply((id) => {
        port(id).beacon = raw === "beacon";
      });
    if (raw === "snmp trap link-status" || raw === "no snmp trap link-status")
      return apply((id) => {
        port(id).linkTraps = !raw.startsWith("no ");
      });
    const portVsan = raw.match(/^switchport vsan (\d+)$/);
    if (portVsan || raw === "no switchport vsan") {
      const v = portVsan ? Number(portVsan[1]) : 1;
      if (!s.vsans[v]) return fail("VSAN does not exist.");
      return apply((id) => {
        port(id).vsan = v;
      });
    }
    const resetField: Record<string, () => Result> = {
      "no switchport speed": () =>
        apply((id) => {
          port(id).speed = 32;
          port(id).speedAuto = false;
        }),
      "no switchport mode": () =>
        apply((id) => {
          port(id).overrides = port(id).overrides?.filter((x) => x !== "mode");
          port(id).mode = (s.baseline.global["system default switchport mode"]
            ?.split(" ")
            .at(-1) ?? "F") as "F" | "E" | "auto";
        }),
      "no switchport trunk mode": () =>
        apply((id) => {
          port(id).overrides = port(id).overrides?.filter((x) => x !== "trunk");
          port(id).trunk = /(?:on|auto)$/.test(
            s.baseline.global["system default switchport trunk mode"] ?? "",
          );
        }),
      "no switchport trunk allowed vsan": () =>
        apply((id) => {
          port(id).allowedVsans = [1, 10, 20];
        }),
    };
    if (resetField[raw]) return resetField[raw]();
    const endpoint = raw.match(
      /^lab endpoint (disconnect|connect (Initiator|Target|Switch) pwwn (\S+))$/i,
    );
    if (endpoint) {
      if (endpoint[1].toLowerCase() === "disconnect")
        return apply((id) => {
          port(id).connected = false;
        });
      if (ids.length !== 1)
        return fail("Connect one endpoint at a time (unique PWWN required).");
      const wwn = endpoint[3].toLowerCase();
      if (!wwnPattern.test(wwn)) return fail("Invalid PWWN.");
      if (
        Object.values(s.ports).some(
          (p) => p.id !== ids[0] && p.connected && p.wwn === wwn,
        )
      )
        return fail("PWWN already connected to another port.");
      return apply((id) => {
        port(id).connected = true;
        port(id).wwn = wwn;
        port(id).role =
          endpoint[2][0].toUpperCase() + endpoint[2].slice(1).toLowerCase();
      });
    }
    if (raw === "shutdown" || raw === "no shutdown")
      return apply((id) => {
        port(id).overrides = [
          ...new Set([...(port(id).overrides ?? []), "adminDown"]),
        ];
        port(id).adminDown = raw === "shutdown";
        s.logs.push(
          `%PORT-5-IF_${raw === "shutdown" ? "DOWN" : "UP"}: ${id} administratively ${raw === "shutdown" ? "disabled" : "enabled"}`,
        );
      });
    if (raw === "no description" || raw === "no switchport description")
      return apply((id) => {
        port(id).description = "";
      });
    const desc = raw.match(/^(?:switchport )?description (.+)$/);
    if (desc)
      return apply((id) => {
        port(id).description = desc[1].slice(0, 160);
      });
    const mode = raw.match(/^switchport mode (F|E|auto)$/i);
    if (mode)
      return apply((id) => {
        port(id).overrides = [
          ...new Set([...(port(id).overrides ?? []), "mode"]),
        ];
        port(id).mode =
          mode[1].toLowerCase() === "auto"
            ? "auto"
            : (mode[1].toUpperCase() as "E" | "F");
      });
    const speed = raw.match(/^switchport speed (\d+|auto)$/);
    if (speed) {
      const n = speed[1] === "auto" ? 32 : Number(speed[1]) / 1000;
      if (![2, 4, 8, 16, 32].includes(n))
        return fail("Supported speeds: auto, 2000, 4000, 8000, 16000, 32000.");
      return apply((id) => {
        port(id).speed = n;
        port(id).speedAuto = speed[1] === "auto";
      });
    }
    const trunk = raw.match(/^switchport trunk mode (on|off|auto)$/);
    if (trunk)
      return apply((id) => {
        port(id).overrides = [
          ...new Set([...(port(id).overrides ?? []), "trunk"]),
        ];
        port(id).trunk = trunk[1] !== "off";
      });
    const allowed = raw.match(
      /^switchport trunk allowed vsan (?:(add|remove) )?(\S+)$/,
    );
    if (allowed) {
      const list = resolveVsanList(allowed[2]);
      if (!list)
        return fail(
          "Invalid VSAN list. Use IDs, ranges or comma-separated IDs.",
        );
      return apply((id) => {
        const p = port(id);
        p.allowedVsans =
          allowed[1] === "add"
            ? [...new Set([...p.allowedVsans, ...list])].sort((a, b) => a - b)
            : allowed[1] === "remove"
              ? p.allowedVsans.filter((v) => !list.includes(v))
              : list;
      });
    }
    const channel = raw.match(/^(no )?channel-group (\d+)(?: force)?$/);
    if (channel) {
      const n = Number(channel[2]);
      if (n < 1 || n > 256) return fail("Port-channel ID must be 1-256.");
      if (current.mode === "port-channel")
        return fail("Only physical interfaces can join a channel group.");
      if (channel[1] && ids.some((id) => port(id).portChannel !== n))
        return fail("Interface is not in this channel group.");
      if (!channel[1])
        s.baseline.portChannels[String(n)] ??= makeChannel(
          String(n),
          port(ids[0]),
        );
      return apply((id) => {
        const pc = s.baseline.portChannels[String(n)];
        if (!channel[1] && pc) {
          for (const field of [
            "mode",
            "speed",
            "speedAuto",
            "trunk",
            "allowedVsans",
            "bbCredit",
            "vsan",
          ] as const)
            Object.assign(port(id), { [field]: structuredClone(pc[field]) });
        }
        port(id).portChannel = channel[1] ? null : n;
      });
    }
  }
  if (current.mode === "vsan") {
    const resetName = raw.match(/^no vsan (\d+) name(?: \S+)?$/);
    if (resetName) {
      const v = s.vsans[Number(resetName[1])];
      if (!v) return fail("VSAN does not exist.");
      v.name = v.id === 1 ? "default" : "VSAN" + String(v.id).padStart(4, "0");
      return configChanged();
    }
    const v = raw.match(
      /^(no )?vsan (\d+)(?: (name) (\S+)| (interface) (.+)| (suspend))?$/,
    );
    if (v) {
      const [, no, id, , quotedName, , portRange, suspended] = v,
        name = quotedName?.replace(/^"|"$/g, ""),
        n = Number(id);
      if (!validVsan(n))
        return fail("VSAN ID must be 1-4093 (4079 is reserved).");
      if (no && !s.vsans[n]) return fail(`VSAN ${n} does not exist.`);
      if (no && !suspended && !portRange) {
        if (n === 1) return fail("Default VSAN 1 cannot be deleted.");
        if (s.pendingZones[n])
          return fail("Commit or discard the pending zoning session first.");
        for (const prefix of [
          "zone mode",
          "zoneset distribute full",
          "zoneset overwrite-control",
        ])
          delete s.baseline.global[`${prefix} vsan ${n}`];
        delete s.vsans[n];
        Object.values(s.ports).forEach((p) => {
          if (p.vsan === n) p.vsan = 1;
        });
        Object.keys(s.zones)
          .filter((k) => k.startsWith(`${n}:`))
          .forEach((k) => delete s.zones[k]);
        Object.keys(s.zoneSets)
          .filter((k) => k.startsWith(`${n}:`))
          .forEach((k) => delete s.zoneSets[k]);
        Object.keys(s.aliases)
          .filter((k) => k.startsWith(`${n}:`))
          .forEach((k) => delete s.aliases[k]);
        delete s.activeZoneSets[n];
        return configChanged();
      }
      const ids = portRange ? resolvePorts(s, portRange) : [];
      if (!ids) return fail("Invalid interface range.");
      if (name && !/^[a-zA-Z0-9_][\w.-]{0,63}$/.test(name))
        return fail("Invalid VSAN name.");
      s.vsans[n] ??= {
        id: n,
        name: `VSAN${n.toString().padStart(4, "0")}`,
        suspended: false,
        domain: s.model === "9710" ? 1 : 2,
        priority: s.fcdomainPriority,
        defaultZone: "deny",
      };
      if (name) s.vsans[n].name = name;
      if (suspended) s.vsans[n].suspended = !no;
      ids.forEach((id) => {
        s.ports[id].vsan = no ? 1 : n;
      });
      return configChanged();
    }
  }
  if (current.mode === "device-alias") {
    const m = raw.match(/^(no )?device-alias name (\S+)(?: pwwn (\S+))?$/);
    if (m) {
      if (!validName(m[2])) return fail("Invalid alias name.");
      if (!m[1] && (!m[3] || !wwnPattern.test(m[3])))
        return fail("Invalid pWWN.");
      s.pendingAliases[m[2]] = m[1] ? "" : m[3].toLowerCase();
      return done();
    }
  }
  return fail(
    `Invalid or unsupported command: ${raw}. Type ? for commands in this mode.`,
  );
}
