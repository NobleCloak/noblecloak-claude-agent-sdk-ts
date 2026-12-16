import { describe, expect, it } from 'vitest';

import type { RecordedRequest } from '../src/fake-model.js';
import { unstreamedRequests } from './support.js';

const messages = (body: unknown): RecordedRequest => ({
  method: 'POST',
  url: '/v1/messages?beta=true',
  body,
});

describe('unstreamedRequests', () => {
  it('accepts a streamed request that lists tools', () => {
    expect(unstreamedRequests([messages({ stream: true, tools: [{ name: 'Bash' }] })])).toEqual([]);
  });

  it('names a request that did not ask for a stream', () => {
    const request = messages({ stream: false, tools: [{ name: 'Bash' }] });
    expect(unstreamedRequests([request])).toEqual([request]);
    const absent = messages({ tools: [{ name: 'Bash' }] });
    expect(unstreamedRequests([absent])).toEqual([absent]);
  });

  it('names a request that listed no tools, or had no JSON body', () => {
    const none = messages({ stream: true, tools: [] });
    const missing = messages({ stream: true });
    const noBody = messages(undefined);
    expect(unstreamedRequests([none, missing, noBody])).toEqual([none, missing, noBody]);
  });
});
