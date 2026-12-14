import { describe, expect, it } from "vitest";
import { execute } from "../src/lib/engine";
import { createSwitch, freshSession, migrateSwitch } from "../src/lib/model";
import { sanDemoCommands } from "../src/lib/san-demo";

function lab() {
  let state = createSwitch("9710"),
    session = freshSession();
  function send(command: string, error = false) {
    const result = execute(state, session, command);
    expect(result.error, `${command}\n${result.output}`).toBe(error);
    state = result.state;
    session = result.session;
    return result.output;
  }
  return {
    send,
    run(...commands: string[]) {
      for (const command of commands) send(command);
    },
    get state() {
      return state;
    },
    refresh() {
      state = migrateSwitch(JSON.parse(JSON.stringify(state)));
      session = freshSession();
    },
  };
}
const host = "21:00:00:24:ff:01:00:01";
const disk = "50:00:09:73:00:01:00:01";
const ping = `fcping pwwn ${disk} vsan 10`;

describe("Enhanced zoning", () => {
  it("keeps the last active fabric and startup config until commit and save", () => {
    const l = lab();
    l.run(
      "conf t",
      "zone mode enhanced vsan 10",
      "zone name ESXI01_STORAGE01 vsan 10",
      `no member pwwn ${disk}`,
      "zoneset activate name PROD_FABRIC vsan 10",
    );
    expect(l.send("show zone pending-diff vsan 10")).toContain(
      "- zone name ESXI01_STORAGE01 vsan 10 member pwwn " + disk,
    );
    expect(l.send("show zone status vsan 10")).toContain("session: pending");
    expect(l.send("show zone pending vsan 10")).not.toContain(disk);
    expect(l.send("show zone active vsan 10")).toContain(disk);
    expect(l.send(ping)).toContain("5 frames received");
    l.run("copy run start");
    l.refresh();
    l.run("conf t", "zone commit vsan 10");
    expect(l.send("show zone active vsan 10")).not.toContain(disk);
    expect(l.send(ping)).toContain("zoning access denied");
    expect(l.send("show startup-config zone vsan 10")).toContain(disk);
    l.run("reload");
    expect(l.send(ping)).toContain("5 frames received");
    expect(l.send("show zone pending vsan 10")).toContain("No pending changes");
  });
  it("isolates sessions, rejects invalid activation, supports abort, rename and full database recovery", () => {
    const l = lab();
    l.run(
      "conf t",
      "system default zone mode enhanced",
      "zone rename ESXI01_STORAGE01 RENAMED vsan 10",
      "zone name Z20 vsan 20",
      "zoneset name SET20 vsan 20",
      "member Z20",
    );
    l.send("zoneset activate name SET20 vsan 20", true);
    l.send("zone mode basic vsan 20", true);
    l.run("zone commit vsan 10");
    expect(l.send("show zoneset name PROD_FABRIC vsan 10")).toContain(
      "member RENAMED",
    );
    expect(l.send("show zone active vsan 10")).toContain("ESXI01_STORAGE01");
    expect(l.send("show zone pending vsan 20")).toContain("Z20");
    l.run(
      "no zone commit vsan 20",
      "copy active-zoneset full-zoneset vsan 10",
      "zone commit vsan 10",
    );
    expect(l.send("show zoneset name PROD_FABRIC vsan 10")).toContain(
      "member ESXI01_STORAGE01",
    );
    expect(l.send("show zone vsan 20")).toBe("No zones found.");
    l.run("zone name TEMP vsan 20", "zone abort vsan 20");
    expect(l.send("show zone status vsan 20")).toContain("session: none");
  });
  it("freezes alias members on activation and respects the pending alias database", () => {
    const l = lab();
    l.run(
      "conf t",
      "fcalias name DISK vsan 10",
      "member pwwn " + disk,
      "zone name APP vsan 10",
      "member fcalias DISK",
      "member device-alias ESXI01_HBA_A",
      "zoneset name APPSET vsan 10",
      "member APP",
      "zoneset activate name APPSET vsan 10",
      "fcalias name DISK vsan 10",
      "no member pwwn " + disk,
    );
    expect(l.send(ping)).toContain("5 frames received");
    expect(l.send("show zone active member pwwn " + disk)).toContain("APP");
    expect(l.send("show zone member pwwn " + disk)).not.toContain(
      "zone name APP ",
    );
    l.send("zoneset activate name APPSET vsan 10", true);
    l.send("no fcalias name DISK vsan 10", true);
    expect(l.send(ping)).toContain("5 frames received");
  });
  it("retains the SAN demo under system default enhanced zoning", () => {
    const l = lab();
    l.run("conf t", "system default zone mode enhanced", "end");
    l.run(...sanDemoCommands(l.state));
    expect(l.send("show zoneset active vsan 30")).toContain("SAN_DEMO");
  });
});

describe("Operations and diagnostics", () => {
  it("traces live logins from interface to alias and separates offline members", () => {
    const l = lab();
    expect(l.send("sh flogi database int fc1/1")).toContain(host);
    expect(l.send("sh fcns database fcid 0x0a0000 detail")).toContain(
      "ESXI01_HBA_A",
    );
    expect(l.send("show device-alias pwwn " + host)).toContain("ESXI01_HBA_A");
    expect(
      l.send("show zone member device-alias ESXI01_HBA_A vsan 10"),
    ).toContain("ESXI01_STORAGE01");
    expect(l.send("fctrace device-alias STORAGE01_CTL_A vsan 10")).toContain(
      "fc1/1 -> fc1/2",
    );
    l.run("lab fault link-down interface fc1/1");
    expect(l.send("fctrace fcid 0x0a0100 vsan 10")).toContain(
      "no active FLOGI",
    );
    expect(l.send("show fcns database pwwn " + host)).not.toContain(host);
    expect(l.send("show zoneset analysis active vsan 10")).toContain(
      "offline: " + host,
    );
    expect(l.send("show zone active member pwwn " + host)).toContain(
      "ESXI01_STORAGE01",
    );
    expect(l.send("show fcdomain address-allocation vsan 10")).toContain(
      "Allocated FCIDs: 1",
    );
    l.send("show fcns database interface fc9/9", true);
    l.send("show zone member pwwn bad", true);
  });
  it("reports range counters, optical and credit faults consistently", () => {
    const l = lab();
    l.run(
      "lab fault crc-errors interface fc1/1",
      "lab fault credit-starvation interface fc1/2",
    );
    expect(l.send("sh int fc1/1-2 counters errors")).toMatch(/fc1\/1 +427/);
    expect(l.send("show interface counters errors non-zero | count")).toBe(
      "Count: 4 lines",
    );
    expect(l.send("show interface fc1/2 bbcredit")).toMatch(
      /fc1\/2 +16 +0 +18204/,
    );
    expect(l.send("show interface fc1/1-2 transceiver details")).toContain(
      "-13.50 dBm",
    );
    l.run("clear lab faults");
    expect(l.send("show interface fc1/1 counters errors")).toContain("427");
    l.run("clear counters interface fc1/1");
    expect(l.send("show interface counters errors non-zero")).not.toContain(
      "fc1/1",
    );
    expect(l.send("show interface fc1/1-2 brief | last 1")).toContain("Admin:");
    l.send("show interface fc1/1-99 counters errors", true);
  });
  it("backs up, compares and restores without overwriting physical state or startup", () => {
    const l = lab();
    l.run(
      "checkpoint clean",
      "copy run bootflash:initial.cfg",
      "conf t",
      "int fc1/1",
      "description MAINT",
      "shutdown",
      "end",
      "copy run start",
      "lab fault link-down interface fc1/1",
    );
    l.refresh();
    expect(l.send("dir bootflash:")).toContain("initial.cfg");
    expect(
      l.send("show diff rollback-patch checkpoint clean running-config"),
    ).toContain("+ interface fc1/1 / description MAINT");
    l.send("checkpoint clean", true);
    l.run("rollback running-config checkpoint clean");
    expect(l.send("show interface fc1/1")).toContain("linkFailure");
    expect(l.send("show startup-config interface fc1/1")).toContain("MAINT");
    expect(l.send("show run interface fc1/1")).not.toContain("MAINT");
    expect(l.send("show file bootflash:initial.cfg")).toContain("ESXi-01");
    l.run("copy bootflash:initial.cfg start");
    expect(l.send("show running-config diff")).toContain("No differences");
    l.run("delete bootflash:initial.cfg", "no checkpoint clean");
    l.send("rollback running-config checkpoint clean", true);
    l.send("show file bootflash:initial.cfg", true);
  });
  it("honors section boundaries, monitor settings and management interface state", () => {
    const l = lab();
    l.run(
      "terminal monitor",
      "terminal length 0",
      "terminal width 130",
      "conf t",
      "interface fc1/1",
    );
    expect(l.send("shutdown")).toContain("IF_DOWN");
    l.run(
      "terminal no monitor",
      "no shutdown",
      "ip name-server 192.0.2.5 192.0.2.6",
      "ip domain-name lab.example",
      "int mgmt0",
      "description OOB",
      "shutdown",
    );
    expect(l.send("show terminal")).toContain("Length: 0 lines, Width: 130");
    expect(l.send("show ip interface brief vrf management")).toContain(
      "administratively down",
    );
    expect(l.send("ping 192.168.1.1")).toContain("100% packet loss");
    expect(l.send("show ip route")).not.toContain("192.168.1.1");
    expect(l.send("show run | section ^interface mgmt0$")).toContain(
      "description OOB",
    );
    expect(l.send("show run zone")).not.toContain("switchport");
    l.run(
      "no shutdown",
      "no ip name-server 192.0.2.5",
      "copy run start",
      "reload",
    );
    expect(l.send("show hosts")).toContain("192.0.2.6");
    expect(l.send("show hosts")).not.toContain("192.0.2.5");
    expect(l.send("show ip arp")).toContain("192.168.1.1");
    l.send("terminal length 999", true);
  });
  it("inspects and removes implicit port channels without removing the wrong membership", () => {
    const l = lab();
    l.run("conf t", "int fc1/47-48", "channel-group 5 force");
    expect(
      l.send("show port-channel database interface port-channel 5"),
    ).toContain("fc1/47,fc1/48");
    l.send("no channel-group 4", true);
    l.run("int port-channel 5", "channel mode active");
    expect(l.send("show port-channel summary")).toContain("ACTIVE");
    l.run("no interface port-channel 5");
    expect(l.send("show port-channel summary")).not.toContain("port-channel5");
    expect(l.state.ports["fc1/47"].portChannel).toBeNull();
  });
});
