import { describe, expect, it } from 'vitest';
// @ts-expect-error untyped on purpose
import { __modelManager, sessionHeaderValue } from '../dsh/index.js';

type Listener = (request: unknown, headers: Headers, next: () => Headers) => Headers;

function hook() {
    const listeners = new Map<string, Listener>();
    __modelManager.registerSessionIdHeader({
        on: (name: string, listener: Listener) => listeners.set(name, listener),
    });
    const listener = listeners.get('llm-pi-ai/request-headers');
    if (!listener) throw new Error('no request-headers listener');
    return (request: unknown, configured: Record<string, string> = {}) => {
        const headers = new Headers(configured);
        return listener(request, headers, () => headers);
    };
}

describe('X-Session-Id on DSH 0.2.3 (llm-pi-ai/request-headers)', () => {
    it('adds the session id to every inference call that has one', () => {
        const run = hook();
        expect(
            run({ provider: 'modlens-tokensapi', model: 'm', sessionId: ' session-abc ' }).get(
                'x-session-id',
            ),
        ).toBe('session-abc');
        expect(
            run({ provider: 'other-route', model: 'm', sessionId: 'session-abc' }).get(
                'x-session-id',
            ),
        ).toBe('session-abc');
        expect(run({ provider: 'p', model: 'm' }).has('x-session-id')).toBe(false);
    });

    it('keeps a header the route configured itself, in any case', () => {
        const run = hook();
        expect(
            run({ sessionId: 'session-abc' }, { 'x-SESSION-id': 'mine' }).get('x-session-id'),
        ).toBe('mine');
    });

    it('leaves out a value it cannot send unaltered', () => {
        for (const id of ['', '   ', 'has space', 'é', 'x'.repeat(257)])
            expect(sessionHeaderValue(id)).toBeUndefined();
        expect(sessionHeaderValue('x'.repeat(256))).toBe('x'.repeat(256));
    });
});
