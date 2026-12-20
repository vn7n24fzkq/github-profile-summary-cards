import request, {assertNoGraphQLErrors, isTooExpensive, restRequest} from '../../src/utils/request';
import {runWithRequestClock} from '../../src/utils/data-cache';
import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';

describe('assertNoGraphQLErrors', () => {
    it('does nothing when there are no errors', () => {
        expect(() => assertNoGraphQLErrors({data: {data: {}}}, 'fallback')).not.toThrow();
        expect(() => assertNoGraphQLErrors({data: {errors: []}}, 'fallback')).not.toThrow();
    });

    it('throws the first error message', () => {
        expect(() => assertNoGraphQLErrors({data: {errors: [{message: 'boom'}]}}, 'fallback')).toThrow('boom');
    });

    it('uses the fallback message when the error has none', () => {
        expect(() => assertNoGraphQLErrors({data: {errors: [{}]}}, 'fallback')).toThrow('fallback');
    });

    it('flags RATE_LIMITED errors with isRateLimit so callers can rotate tokens', () => {
        expect.assertions(1);
        try {
            assertNoGraphQLErrors({data: {errors: [{type: 'RATE_LIMITED', message: 'limit'}]}}, 'fallback');
        } catch (e: any) {
            expect(e.isRateLimit).toBe(true);
        }
    });

    it('flags typeless "rate limit already exceeded" errors too (production outage 2026-07-17)', () => {
        expect.assertions(1);
        try {
            assertNoGraphQLErrors(
                {data: {errors: [{message: 'API rate limit already exceeded for user ID 305432014.'}]}},
                'fallback'
            );
        } catch (e: any) {
            expect(e.isRateLimit).toBe(true);
        }
    });

    it('does not flag non-rate-limit errors', () => {
        expect.assertions(1);
        try {
            assertNoGraphQLErrors({data: {errors: [{type: 'NOT_FOUND', message: 'nope'}]}}, 'fallback');
        } catch (e: any) {
            expect(e.isRateLimit).toBeUndefined();
        }
    });

    it('flags resource-limit errors with isResourceLimit so callers can split the query', () => {
        expect.assertions(2);
        try {
            assertNoGraphQLErrors(
                {data: {errors: [{message: 'Resource limits for this query exceeded.'}]}},
                'fallback'
            );
        } catch (e: any) {
            expect(e.isResourceLimit).toBe(true);
            expect(e.isRateLimit).toBeUndefined();
        }
    });
});

describe('isTooExpensive', () => {
    it('is true for resource-limit rejections', () => {
        expect(isTooExpensive(Object.assign(new Error('x'), {isResourceLimit: true}))).toBe(true);
    });
    it('is true for exhausted gateway timeouts', () => {
        expect(isTooExpensive(Object.assign(new Error('x'), {isGatewayTimeout: true}))).toBe(true);
    });
    it('is false for ordinary errors, rate limits and nullish values', () => {
        expect(isTooExpensive(new Error('x'))).toBe(false);
        expect(isTooExpensive(Object.assign(new Error('x'), {isRateLimit: true}))).toBe(false);
        expect(isTooExpensive(undefined)).toBe(false);
    });
});

describe('gateway-timeout classification', () => {
    it.each([502, 504])(
        'flags an exhausted %i as isGatewayTimeout so callers narrow the query',
        async status => {
            const mock = new MockAdapter(axios);
            mock.onPost('https://api.github.com/graphql').reply(status, {});
            try {
                await expect(request({}, {query: '{x}'})).rejects.toMatchObject({isGatewayTimeout: true});
            } finally {
                mock.restore();
            }
        },
        20000
    );

    it.each([502, 504])(
        'preserves err.response.status on the flagged %i so incident logging stays searchable',
        async status => {
            const mock = new MockAdapter(axios);
            mock.onPost('https://api.github.com/graphql').reply(status, {});
            try {
                const err = await request({}, {query: '{x}'}).catch(e => e);
                expect(err.isGatewayTimeout).toBe(true);
                expect(err.isAxiosError).toBe(true);
                expect(err.response?.status).toBe(status);
            } finally {
                mock.restore();
            }
        },
        20000
    );

    it('off Vercel, a client timeout (stalled connection) is not treated as "too expensive"', async () => {
        const mock = new MockAdapter(axios);
        mock.onPost('https://api.github.com/graphql').timeout();
        try {
            const err = await request({}, {query: '{x}'}).catch(e => e);
            expect(err.code).toBe('ECONNABORTED');
            expect(err.isGatewayTimeout).toBeUndefined();
            expect(isTooExpensive(err)).toBe(false);
        } finally {
            mock.restore();
        }
    }, 20000);

    it('leaves a 404 untouched — a missing resource is not a gateway timeout', async () => {
        const mock = new MockAdapter(axios);
        mock.onPost('https://api.github.com/graphql').reply(404, {});
        try {
            const err = await request({}, {query: '{x}'}).catch(e => e);
            expect(err.isGatewayTimeout).toBeUndefined();
            expect(isTooExpensive(err)).toBe(false);
        } finally {
            mock.restore();
        }
    });
});

describe('GitHub concurrency gate', () => {
    it('caps concurrent GitHub calls at 8 and still completes every request', async () => {
        const mock = new MockAdapter(axios, {delayResponse: 30});
        let inFlight = 0;
        let peak = 0;
        mock.onPost('https://api.github.com/graphql').reply(() => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            return new Promise(resolve =>
                setTimeout(() => {
                    inFlight -= 1;
                    resolve([200, {data: {ok: true}}]);
                }, 20)
            );
        });
        try {
            const results = await Promise.all(
                Array.from({length: 30}, () => request({Authorization: 'bearer t'}, {query: '{x}'}))
            );
            expect(results).toHaveLength(30);
            expect(peak).toBeLessThanOrEqual(8);
            expect(peak).toBeGreaterThan(1); // the gate parallelizes, not serializes
        } finally {
            mock.restore();
        }
    });

    it("hands a failed request's slot to queued waiters under saturation", async () => {
        const mock = new MockAdapter(axios);
        // 404 is not retried by retry-axios, so rejections are immediate. The
        // gate is saturated (8 slow calls), then extra calls QUEUE — two of
        // them fail once they run. If a failure ever dropped its slot instead
        // of handing it down, the remaining waiters would deadlock and this
        // test would time out.
        let served = 0;
        mock.onPost('https://api.github.com/graphql').reply(config => {
            served += 1;
            const body = JSON.parse(config.data);
            if (body.query.includes('FAIL')) return [404, {}];
            return new Promise(resolve => setTimeout(() => resolve([200, {data: {ok: true}}]), 15));
        });
        try {
            const calls = [
                ...Array.from({length: 8}, () => request({}, {query: '{slow}'})), // saturate every slot
                request({}, {query: '{FAIL_1}'}), // queued, then fails
                request({}, {query: '{FAIL_2}'}), // queued, then fails
                ...Array.from({length: 4}, () => request({}, {query: '{slow}'})) // queued behind the failures
            ];
            const settled = await Promise.allSettled(calls);
            expect(settled.filter(s => s.status === 'fulfilled')).toHaveLength(12);
            expect(settled.filter(s => s.status === 'rejected')).toHaveLength(2);
            expect(served).toBe(14); // every queued call actually ran — no lost slots
        } finally {
            mock.restore();
        }
    });
});

describe('request timeout', () => {
    // axios has no timeout by default, so a stalled connection to GitHub would hang the run forever.
    it('sets a timeout on GraphQL requests', async () => {
        const mock = new MockAdapter(axios);
        let seen: number | undefined;
        mock.onPost('https://api.github.com/graphql').reply(config => {
            seen = config.timeout;
            return [200, {data: {}}];
        });
        try {
            await request({}, {query: '{ok}'});
            expect(seen).toBeGreaterThan(0);
        } finally {
            mock.restore();
        }
    });

    it('sets a timeout on REST requests', async () => {
        const mock = new MockAdapter(axios);
        let seen: number | undefined;
        mock.onGet('https://api.github.com/user').reply(config => {
            seen = config.timeout;
            return [200, {}];
        });
        try {
            await restRequest('token', '/user');
            expect(seen).toBeGreaterThan(0);
        } finally {
            mock.restore();
        }
    });
});

describe('Vercel deadline policy', () => {
    // Shift Date.now() forward to simulate elapsed time without slow tests.
    let offsetMs = 0;
    let nowSpy: jest.SpyInstance;
    const realNow = Date.now.bind(Date);
    let mock: MockAdapter;

    beforeEach(() => {
        offsetMs = 0;
        nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
        process.env.VERCEL = '1';
        mock = new MockAdapter(axios);
    });
    afterEach(() => {
        nowSpy.mockRestore();
        delete process.env.VERCEL;
        mock.restore();
    });

    it('does not retry a slow 502 (GitHub says "too expensive") and flags it for the narrow fallback', async () => {
        let calls = 0;
        mock.onPost('https://api.github.com/graphql').reply(() => {
            calls += 1;
            offsetMs += 10000; // GitHub took ~10s before answering 502
            return [502, {}];
        });
        const err = await request({}, {query: '{x}'}).catch(e => e);
        expect(calls).toBe(1);
        expect(err.isGatewayTimeout).toBe(true);
        expect(err.response?.status).toBe(502);
    });

    it('retries a fast 502 blip exactly once', async () => {
        let calls = 0;
        mock.onPost('https://api.github.com/graphql').reply(() => {
            calls += 1;
            return calls === 1 ? [502, {}] : [200, {data: {ok: true}}];
        });
        const res = await request({}, {query: '{x}'});
        expect(calls).toBe(2);
        expect(res.data).toEqual({data: {ok: true}});
    });

    it('gives up after one retry even when both failures are fast', async () => {
        let calls = 0;
        mock.onPost('https://api.github.com/graphql').reply(() => {
            calls += 1;
            return [502, {}];
        });
        const err = await request({}, {query: '{x}'}).catch(e => e);
        expect(calls).toBe(2);
        expect(err.isGatewayTimeout).toBe(true);
    });

    it('never retries rate limits — token rotation handles those', async () => {
        let calls = 0;
        mock.onPost('https://api.github.com/graphql').reply(() => {
            calls += 1;
            return [429, {}];
        });
        const err = await request({}, {query: '{x}'}).catch(e => e);
        expect(calls).toBe(1);
        expect(err.response?.status).toBe(429);
        expect(err.isGatewayTimeout).toBeUndefined();
    });

    it('sets a client timeout of at most 10s, capped by the remaining request budget', async () => {
        const timeouts: Array<number | undefined> = [];
        mock.onPost('https://api.github.com/graphql').reply(config => {
            timeouts.push(config.timeout);
            return [200, {data: {}}];
        });
        await runWithRequestClock(async () => {
            await request({}, {query: '{x}'});
            offsetMs += 20000; // 20s into the request: 6s of budget left
            await request({}, {query: '{x}'});
        });
        expect(timeouts[0]).toBe(10000);
        expect(timeouts[1]).toBeLessThanOrEqual(6000);
        expect(timeouts[1]).toBeGreaterThan(5000);
    });

    it('flags a client timeout like a gateway timeout so callers narrow the query', async () => {
        mock.onPost('https://api.github.com/graphql').timeout();
        const err = await request({}, {query: '{x}'}).catch(e => e);
        expect(err.code).toBe('ECONNABORTED');
        expect(err.isGatewayTimeout).toBe(true);
        expect(isTooExpensive(err)).toBe(true);
    });

    it('refuses to start a GitHub call once the request budget is spent', async () => {
        let calls = 0;
        mock.onPost('https://api.github.com/graphql').reply(() => {
            calls += 1;
            return [200, {data: {}}];
        });
        const err = await runWithRequestClock(async () => {
            offsetMs += 25000; // 25s in: under the 2s minimum attempt window
            return request({}, {query: '{x}'}).catch(e => e);
        });
        expect(calls).toBe(0);
        expect(err.isDeadlineExceeded).toBe(true);
        // Not "too expensive": callers must not fire another (narrow) query.
        expect(isTooExpensive(err)).toBe(false);
    });

    it('applies the same policy to REST calls', async () => {
        let calls = 0;
        mock.onGet('https://api.github.com/users/x/repos').reply(config => {
            calls += 1;
            expect(config.timeout).toBe(10000);
            offsetMs += 10000;
            return [502, {}];
        });
        const err = await restRequest('t', '/users/x/repos').catch(e => e);
        expect(calls).toBe(1);
        expect(err.response?.status).toBe(502);
    });
});
