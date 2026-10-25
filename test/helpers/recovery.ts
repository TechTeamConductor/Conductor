// no-human-stops A1: in Complete auto a stop never parks at `needs_human`; the card waits on the Recovery ladder instead.
// Old "parks in Complete auto" expectations use this to assert the new state on purpose (listed in .techteam/runs/evidence/no-human-stops-A1.md).
import assert from 'node:assert/strict';
import type { Run } from '../../src/types.ts';
import type { RecoveryCode, RunRecovery } from '../../src/pipeline/recovery.ts';

/** The run waits on the ladder (status paused, pauseKind recovery, a scheduled check) and was NOT parked. Returns its recovery record. */
export function recovering(r: Run, code?: RecoveryCode, msg?: string): RunRecovery {
  const why = msg ?? `status ${r.status}${r.needsHuman ? `: ${r.needsHuman.reason}` : ''}`;
  assert.equal(r.status, 'paused', why);
  assert.equal(r.pauseKind, 'recovery', why);
  assert.ok(r.recovery, 'run.recovery is set');
  assert.equal(r.needsHuman, undefined, 'never parked at needs_human');
  assert.ok(r.recovery.nextAt > 0 && r.pausedUntil === r.recovery.nextAt, 'a scheduled check');
  if (code) assert.equal(r.recovery.code, code);
  return r.recovery;
}
