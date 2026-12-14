import { describe, it, expect } from 'vitest';
import { createSwitch, freshSession, migrateSwitch } from '../src/lib/model';
import type { Model } from '../src/lib/model';
import { execute } from '../src/lib/engine';
import fixtures from './fixtures/baseline-2026.json';
function lab(model: Model = '9710') {
  let state = createSwitch(model), session = freshSession();
  return { run(command: string) { const r = execute(state,session,command); state=r.state; session=r.session; return r; }, get state() {return state;} };
}
describe('2026 workbook coverage (sanitized concrete parameters)', () => {
  for (const fixture of fixtures) it(`replays every command in ${fixture.sheet}`, () => {
    const l = lab(fixture.model as Model);
    l.run('config t');
    for (const {cell,command} of fixture.commands) {
      const r=l.run(command); expect(r.error,`${fixture.sheet}!${cell}: ${command}\n${r.output}`).toBe(false);
    }
    if (fixture.commands.some(c=>c.command.startsWith('port-monitor'))) {
      expect(l.state.baseline.sections['port-monitor name Monitor_ACCESS_PORT']['counter sync-loss']).toContain('portguard errordisable');
      expect(l.state.ports['fc1/45'].portChannel).toBe(10);
      expect(l.state.ports['fc1/45'].mode).toBe('E');
      expect(l.run('show zone status vsan 110').output).toContain('mode: enhanced');
      expect(l.run('show interface transceiver details | i ^fc|pid').output).toContain('Cisco pid');
      l.run('copy run start');
      const saved = structuredClone(l.state.baseline);
      l.run('no port-monitor name Monitor_ACCESS_PORT');
      l.run('reload');
      expect(l.state.baseline).toEqual(saved);
      expect(l.run('show startup-config').output).toContain('port-monitor name Monitor_ACCESS_PORT');
    }
  });
  it('validates contexts, parameters, rollback and unknown commands', () => {
    const l=lab();
    expect(l.run('port-monitor name TEST').error).toBe(true);
    l.run('conf t');
    for (const command of ['logging server 999.1.1.1','clock timezone CST 99 0','port-monitor activate MISSING','zone mode enhanced vsan 999','aaa unsupported xyz']) {
      const before=structuredClone(l.state);expect(l.run(command).error,command).toBe(true);expect(l.state).toEqual(before);
    }
    l.run('line vty');l.run('exec-timeout 10');l.run('session-limit 10');
    expect(l.run('show line').output).toContain('session-limit 10');
    l.run('no session-limit 10');expect(l.run('show line').output).not.toContain('session-limit');
    l.run('event manager applet TEST');
    expect(l.run('action 1.0 syslog priority warnings msg "hello; world | test"').error).toBe(false);
    l.run('end');l.run('event manager run TEST');
    expect(l.run('show logging').output).toContain('hello; world | test');
  });
  it('erases startup only, then reloads an empty baseline', () => {
    const l=lab();l.run('conf t');l.run('switchname TEST');l.run('copy run start');l.run('write erase');
    expect(l.state.hostname).toBe('TEST');expect(l.run('show startup-config').output).toContain('empty');
    expect(l.run('reload').error).toBe(false);expect(l.state.hostname).toBe('MDS-9710');expect(Object.keys(l.state.zones)).toHaveLength(0);
  });
  it('migrates older browser snapshots', () => {
    const s=createSwitch('9710');delete (s as Partial<typeof s>).baseline;
    const migrated=migrateSwitch(s);expect(migrated.baseline.portChannels).toEqual({});
  });
});

it('applies system defaults while preserving explicit interface overrides', () => {
  const l=lab();l.run('conf t');l.run('int fc1/3');l.run('no shutdown');
  l.run('system default switchport shutdown');
  expect(l.state.ports['fc1/3'].adminDown).toBe(false);
  expect(l.state.ports['fc1/4'].adminDown).toBe(true);
  l.run('default interface fc1/3');expect(l.state.ports['fc1/3'].adminDown).toBe(true);
  l.run('no system default switchport shutdown');expect(l.state.ports['fc1/3'].adminDown).toBe(false);
});
it('retains empty port-channel settings, inherits them and exposes configuration', () => {
  const l=lab();l.run('conf t');l.run('int port-channel 12');l.run('channel mode active');
  l.run('switchport mode E');l.run('switchport speed 16000');l.run('switchport rate-mode dedicated');
  expect(l.run('show run interface port-channel 12').output).toContain('rate-mode dedicated');
  l.run('int fc1/3-4');l.run('channel-group 12 force');
  expect(l.state.ports['fc1/4'].speed).toBe(16);
  l.run('int port-channel 12');l.run('switchport speed 8000');
  expect(l.state.ports['fc1/4'].speed).toBe(8);
  expect(l.run('show port-channel summary').output).toContain('port-channel12');
});
