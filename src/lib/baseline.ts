import type { ConfigSnapshot, Context, Session, SwitchState, Port } from './model';
import { context } from './model';

export type BaselineState = {
  global: Record<string, string>;
  sections: Record<string, Record<string, string>>;
  portChannels: Record<string, Port>;
  version: string;
  images: { kickstart: string; system: string } | null;
};
export const freshBaseline = (): BaselineState => ({ global: {}, sections: {}, portChannels: {}, version: '9.4(2)', images: null });
export function baselineConfig(s: ConfigSnapshot): string[] {
  return [
    ...Object.values(s.baseline.global).filter(x => !x.startsWith("port-monitor activate ")),
    ...Object.entries(s.baseline.sections).filter(([header]) => !header.startsWith("interface ")).flatMap(([header, entries]) => [header, ...Object.values(entries).map(x => `  ${x}`), 'exit']),
    ...Object.values(s.baseline.global).filter(x => x.startsWith("port-monitor activate ")),
  ];
}
const ip = (v: string) => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(v) && v.split('.').every(x => +x <= 255);
const counters = 'link-loss|sync-loss|signal-loss|invalid-words|invalid-crc|state-change|tx-discards|lr-rx|lr-tx|timeout-discards|credit-loss-reco|tx-credit-not-available|rx-datarate|tx-datarate|tx-slowport-oper-delay|txwait';
export const BASELINE_CONFIG = [
  'password strength-check', 'username <name> password <password> role network-admin',
  'no hardware ejector enable', 'power redundancy-mode insrc-redundant',
  'system default switchport shutdown', 'system default switchport trunk mode off', 'system default switchport mode F',
  'system default zone mode enhanced', 'system default zone distribute full',
  ...['no-credit-drop', 'slowport-monitor', 'congestion-drop'].flatMap(t => ['edge', 'core'].map(l => `system timeout ${t} default logical-type ${l}`)),
  'feature tacacs+', 'feature fcip', 'no feature http-server', 'no feature telnet', 'no ip domain-lookup', 'clock timezone CST 8 0',
  'line console', 'line vty', 'no ntp distribute', 'ntp server <address> prefer', 'ntp commit', 'ntp abort',
  'port-monitor check-interval 10', 'port-monitor name <name>', 'port-monitor activate <name>', 'no port-monitor activate slowdrain',
  'zone mode enhanced vsan <id>', 'zoneset overwrite-control vsan <id>',
  'logging timestamp milliseconds', 'logging monitor', 'no logging console', 'logging server <address> port 3502', 'logging level eem_policy_dir 4',
  'tacacs-server key 7 <key>', 'tacacs-server host <address>', 'aaa group server tacacs+ <name>', 'aaa group server radius <name>',
  'aaa authentication login default group <name> local', 'aaa authentication login console local',
  'aaa authorization config-commands default group <name> local', 'aaa authorization commands default group <name> local', 'aaa accounting default group <name>',
  'snmp-server community <community> group network-operator', 'event manager applet <name>',
];
export const BASELINE_SHOW = ['show port-monitor', 'show port-monitor active', 'show ntp status', 'show aaa', 'show tacacs-server', 'show snmp community', 'show line', 'show system default', 'show system timeout', 'show event manager policy registered', 'show install all status', 'show boot', 'show interface transceiver details'];
export const BASELINE_MODES: Record<string, string[]> = {
  line: ['exec-timeout <minutes>', 'session-limit <count>'],
  'port-monitor': ['logical-type core', 'logical-type edge', `counter link-loss poll-interval 60 delta rising-threshold 5 event 4 falling-threshold 0 event 4`, 'no monitor counter signal-loss'],
  'aaa-group': ['server <address>', 'no server <address>'],
  eem: ['action 1.0 syslog priority warnings msg "Test alert"', 'event none'],
};
// Explicit grammar only: unknown commands must still fail in the engine.
export function executeBaseline(s: SwitchState, session: Session, raw: string): { output: string; error: boolean } | null {
  const b = s.baseline, c = context(session);
  const ok = (output = '') => { s.revision++; return {output, error: false}; };
  const fail = (output: string) => ({output: `% ${output}`, error: true});
  const no = raw.startsWith('no '), cmd = no ? raw.slice(3) : raw;
  const put = (db: Record<string,string>, key: string, retainNo = false) => {
    if (no && !retainNo) delete db[key]; else db[key] = raw;
    return ok();
  };
  let m: RegExpMatchArray | null;
  if ((m = raw.match(/^install all kickstart (\S+\.bin) system (\S+\.bin)$/))) {
    b.images = {kickstart: m[1], system: m[2]};
    const version = m[2].match(/mz\.(\d+)\.(\d+)\.(\d+)([a-z]*)\.bin$/i);
    b.version = version ? `${version[1]}.${version[2]}(${version[3]}${version[4]})` : 'simulated';
    return ok('Install completed (simulation only; no image downloaded or executed).');
  }
  if (raw.startsWith('show ')) {
    if (raw === 'show install all status' || raw === 'show boot') return {output: b.images ? `Simulated install complete\nKickstart: ${b.images.kickstart}\nSystem: ${b.images.system}` : 'No simulated image installation.', error: false};
    const prefixes: Record<string,string[]> = {
      'show port-monitor': ['port-monitor'], 'show port-monitor active': ['port-monitor activate'],
      'show aaa': ['aaa'], 'show tacacs-server': ['tacacs-server'], 'show snmp community': ['snmp-server community'],
      'show line': ['line'], 'show system default': ['system default'], 'show system timeout': ['system timeout'],
      'show event manager policy registered': ['event manager'], 'show ntp status': ['ntp'],
    };
    let p = prefixes[raw];
    if ((m = raw.match(/^show port-monitor name (\S+)$/))) p = [`port-monitor name ${m[1]}`];
    if (p) {
      const lines = Object.values(b.global).filter(x => p.some(k => x.replace(/^no /,'').startsWith(k) && !(raw === 'show port-monitor active' && x.startsWith('no '))));
      for (const [h, entries] of Object.entries(b.sections)) if (p.some(k => h === k || h.startsWith(k + ' '))) lines.push(h, ...Object.values(entries).map(x => `  ${x}`));
      if (raw === 'show ntp status') lines.push(...s.ntpServers.filter(x => !b.global['ntp server ' + x]).map(x => `ntp server ${x}`), 'Clock synchronization: simulated (no network I/O)');
      return {output: lines.join('\n') || 'No configuration.', error: false};
    }
    return null;
  }
  if ((m = raw.match(/^event manager run (\S+)$/))) {
    const actions = b.sections[`event manager applet ${m[1]}`];
    if (!actions) return fail('Applet does not exist.');
    Object.values(actions).filter(x => x.startsWith('action ')).sort((a,z) => parseFloat(a.slice(7))-parseFloat(z.slice(7))).forEach(x => s.logs.push(`%EEM-4-USER: ${x.match(/msg "(.*)"$/)?.[1] ?? x}`));
    return ok('Applet executed (simulated).');
  }
  if (c.mode === 'exec') return null;
  if ((m = cmd.match(/^(line (console|vty)|port-monitor name ([\w.-]+)|aaa group server (tacacs\+|radius) ([\w.-]+)|event manager applet ([\w.-]+))$/))) {
    if (no) { delete b.sections[cmd]; if (cmd.startsWith('port-monitor')) delete b.global[`port-monitor activate ${m[3]}`]; return ok(); }
    b.sections[cmd] ??= {};
    const mode: Context['mode'] = cmd.startsWith('line') ? 'line' : cmd.startsWith('port-monitor') ? 'port-monitor' : cmd.startsWith('aaa') ? 'aaa-group' : 'eem';
    session.stack = [{mode:'exec'}, {mode:'config'}, {mode,key:cmd}]; return ok();
  }
  const section = b.sections[c.key ?? ''];
  if (section) {
    if (c.mode === 'line' && (m = cmd.match(/^(exec-timeout|session-limit) (\d+)$/))) {
      if (+m[2] > 525600 || (m[1] === 'session-limit' && (+m[2] < 1 || +m[2] > 64))) return fail('Value out of range.');
      return put(section,m[1]);
    }
    if (c.mode === 'aaa-group' && (m = cmd.match(/^server (\S+)$/))) { if (!ip(m[1])) return fail('Invalid server address.'); return put(section,cmd); }
    if (c.mode === 'eem' && (m = cmd.match(/^action (\d+(?:\.\d+)?) syslog priority (emergencies|alerts|critical|errors|warnings|notifications|informational|debugging) msg "(.*)"$/))) return put(section,`action ${m[1]}`);
    if (c.mode === 'eem' && cmd === 'event none') return put(section,'event');
    if (c.mode === 'port-monitor') {
      if (/^logical-type (edge|core|all)$/.test(cmd)) return put(section,'logical-type');
      if ((m = cmd.match(new RegExp(`^monitor counter (${counters})$`)))) return put(section,`monitor counter ${m[1]}`,true);
      if ((m = cmd.match(new RegExp(`^counter (${counters}) poll-interval (\\d+) delta rising-threshold (\\d+) event ([1-5]) falling-threshold (\\d+) event ([1-5])(?: warning-threshold (\\d+))?(?: portguard (errordisable))?$`)))) {
        if (+m[2] < 1 || +m[2] > 86400 || +m[5] > +m[3] || (m[7] && +m[7] > +m[3])) return fail('Invalid counter interval or thresholds.');
        return put(section,`counter ${m[1]}`);
      }
      if (no && (m = cmd.match(new RegExp(`^counter (${counters})$`)))) return put(section,cmd);
    }
  }
  if (no && (m = cmd.match(/^(logging level|snmp-server community|action) (\S+)$/))) {
    if (m[1] === 'action') {
      if (c.mode !== 'eem' || !section) return fail('Enter an EEM applet first.');
      return put(section,cmd);
    }
    return put(b.global,cmd);
  }
  if (no && /^(tacacs-server key|clock timezone|port-monitor check-interval|logging timestamp)$/.test(cmd)) return put(b.global,cmd);
  if (no && /^(exec-timeout|session-limit)$/.test(cmd) && c.mode === 'line' && section) return put(section,cmd);
  if ((m = cmd.match(/^ntp server (\S+)( prefer)?$/))) {
    if (!ip(m[1]) && !/^(?:[\w-]+\.)+[a-z]{2,}$/i.test(m[1])) return fail('Invalid NTP server.');
    s.ntpServers = s.ntpServers.filter(x => x !== m![1]);
    if (!no) s.ntpServers.push(m[1]);
    delete b.global[`ntp server ${m[1]}`];
    if (!no && m[2]) b.global[`ntp server ${m[1]}`] = raw;
    return ok();
  }
  if (/^ntp (commit|abort)$/.test(cmd)) return ok(`NTP ${cmd.slice(4)} completed (local configuration; distribution is simulated).`);
  if ((m = cmd.match(/^port-monitor activate ([\w.-]+)$/))) {
    if (!no && m[1] !== 'slowdrain' && !b.sections[`port-monitor name ${m[1]}`]) return fail('Port-monitor policy does not exist.');
    return put(b.global,cmd,true);
  }
  if ((m = cmd.match(/^port-monitor check-interval (\d+)$/))) { if (+m[1] < 1 || +m[1] > 3600) return fail('Interval must be 1-3600.'); return put(b.global,'port-monitor check-interval'); }
  if ((m = cmd.match(/^(zone mode (enhanced|basic)|zoneset overwrite-control|zoneset distribute full) vsan (\d+)$/))) {
    if (!s.vsans[+m[3]]) return fail('VSAN does not exist.');
    if (cmd.startsWith("zone mode") && s.pendingZones[+m[3]]) return fail("Commit or discard the pending zoning session first.");
    const key = `${cmd.startsWith('zone mode') ? 'zone mode' : m[1]} vsan ${m[3]}`;
    return put(b.global,key);
  }
  if ((m = cmd.match(/^username ([\w.-]+)(?: password (?:[0-7] )?(\S+) role (network-admin|network-operator))?$/))) {
    if (!no && !m[2]) return fail('Password and role are required.');
    s.users = s.users.filter(x => x !== m![1]); if (!no) s.users.push(m[1]);
    return put(b.global,`username ${m[1]}`);
  }
  if ((m = cmd.match(/^clock timezone ([\w+-]+) (-?\d+) (\d+)$/))) { if (+m[2] < -12 || +m[2] > 14 || +m[3] > 59) return fail('Invalid timezone offset.'); return put(b.global,'clock timezone'); }
  if ((m = cmd.match(/^(logging server|tacacs-server host) (\S+)(?: port (\d+))?$/))) {
    if (!ip(m[2]) || (m[3] && (+m[3] < 1 || +m[3] > 65535))) return fail('Invalid server address or port.');
    return put(b.global,`${m[1]} ${m[2]}`);
  }
  const rules: [RegExp, (m: RegExpMatchArray) => string, boolean?][] = [
    [/^(password strength-check|hardware ejector enable|ip domain-lookup|ntp distribute|logging monitor|logging console)$/, m=>m[1], true],
    [/^power redundancy-mode (insrc-redundant|redundant|combined)$/, ()=> 'power redundancy-mode'],
    [/^system default switchport (shutdown|trunk mode (?:on|off|auto)|mode (?:F|E|auto))$/, m=>`system default switchport ${m[1].split(' ').slice(0,m[1].startsWith('trunk')?2:1).join(' ')}`, true],
    [/^system default zone (mode (?:enhanced|basic)|distribute (?:full|active))$/, m=>`system default zone ${m[1].split(' ')[0]}`],
    [/^system timeout (no-credit-drop|slowport-monitor|congestion-drop) (default|\d+) logical-type (edge|core)$/, m=>`system timeout ${m[1]} logical-type ${m[3]}`],
    [/^logging timestamp (milliseconds|seconds)$/, ()=> 'logging timestamp'],
    [/^logging level ([\w-]+) ([0-7])$/, m=>`logging level ${m[1]}`],
    [/^tacacs-server key (?:[07] )?(?:"[^"]+"|\S+)$/, ()=> 'tacacs-server key'],
    [/^aaa (authentication login (?:default|console)|authorization (?:commands|config-commands) default|accounting default) (?:local|group [\w.-]+(?: local)?)$/, m=>`aaa ${m[1]}`],
    [/^snmp-server community (\S+) group (network-admin|network-operator)$/, m=>`snmp-server community ${m[1]}`],
  ];
  for (const [regex,key,retain] of rules) {
    const match = cmd.match(regex);
    if (!match) continue;
    if (cmd.startsWith("system default zone mode") && Object.keys(s.pendingZones).length)
      return fail("Commit or discard pending zoning sessions first.");
    if (cmd === 'system default switchport shutdown') {
      for (const p of Object.values(s.ports)) if (!p.overrides?.includes('adminDown')) p.adminDown = !no;
    }
    if (cmd.startsWith('system default switchport mode ')) {
      for (const p of Object.values(s.ports)) if (!p.overrides?.includes('mode')) p.mode = no ? 'F' : cmd.split(' ').at(-1) as Port['mode'];
    }
    if (cmd.startsWith('system default switchport trunk mode ')) {
      for (const p of Object.values(s.ports)) if (!p.overrides?.includes('trunk')) p.trunk = !no && !cmd.endsWith('off');
    }
    return put(b.global,key(match),retain);
  }
  return null;
}
