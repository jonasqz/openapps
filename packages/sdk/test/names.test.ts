import { describe, expect, it } from 'vitest';
import { APP_NAME_PATTERN } from '@openapps/app-manifest/names';
import { AppCallError, callAppTool, callerOf } from '../src/index.js';

/**
 * Eine Regel fuer App-Namen (Befund 4): Das SDK nimmt genau die Namen an, die
 * die Control Plane vergibt, nicht mehr und nicht weniger.
 */
describe('App-Namen im SDK folgen der Regel aus @openapps/app-manifest', () => {
  it('callerOf erkennt keinen App-Aufrufer mit einem Namen ausserhalb der Regel', () => {
    for (const name of ['ab', 'x', 'crm-', `a${'b'.repeat(40)}`]) {
      expect(APP_NAME_PATTERN.test(name)).toBe(false);
      expect(callerOf({ id: `app:${name}`, email: `${name}@apps.invalid` })).toEqual({
        kind: 'human',
        id: `app:${name}`,
      });
    }
    expect(callerOf({ id: 'app:wiki', email: 'wiki@apps.invalid' })).toEqual({
      kind: 'app',
      app: 'wiki',
    });
  });

  it('callAppTool lehnt ein Ziel ausserhalb der Regel ab, bevor es etwas sendet', async () => {
    const error = await callAppTool(
      'ab',
      'pages.list',
      {},
      {
        fetch: () => {
          throw new Error('darf nicht senden');
        },
      },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppCallError);
    expect((error as AppCallError).code).toBe('invalid_target');
  });
});
