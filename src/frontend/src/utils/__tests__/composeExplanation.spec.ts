import { describe, it, expect } from 'vitest';
import { explanationLines } from '../composeExplanation';

describe('explanationLines', () => {
  it('writes every known part as a plain line', () => {
    const lines = explanationLines({
      code: 'invalid_port',
      summary: 'A port in the compose file is not valid.',
      hint: 'Write the port out.',
      subject: '192.0.2.1:/x.sock',
      service: 'api',
      env_vars: ['PORT', 'HOME'],
    });

    expect(lines).toEqual([
      '',
      'What this means: A port in the compose file is not valid.',
      'Service: api',
      'Value: 192.0.2.1:/x.sock',
      'Write the port out.',
      'Variables this file uses that are already set in the environment compose runs in: PORT, HOME',
    ]);
  });

  it('leaves out the parts that are not known', () => {
    const lines = explanationLines({ code: 'x', summary: 's', hint: 'h', subject: null, service: null, env_vars: [] });

    expect(lines).toEqual(['', 'What this means: s', 'h']);
  });
});
