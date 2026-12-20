import * as core from '@actions/core';
import rax from 'retry-axios';
import type {RetryConfig} from 'retry-axios';
import axios, {AxiosPromise} from 'axios';
import {requestStartedAt} from './data-cache';

rax.attach();

// Without a timeout axios waits forever on a stalled socket, which hangs the whole
// action run (and the gate slot below) instead of failing and retrying.
export const GITHUB_REQUEST_TIMEOUT_MS = 60_000;

// An error thrown from the GraphQL layer, optionally flagged as a rate-limit so
// callers can rotate to another token, or as a resource-limit rejection so
// callers can retry with a cheaper query shape.
export interface GraphQLError extends Error {
    isRateLimit?: boolean;
    isResourceLimit?: boolean;
    isGatewayTimeout?: boolean;
    isDeadlineExceeded?: boolean;
}

// GitHub answers a query it deems too expensive in one of two interchangeable
// ways depending on load: the cost estimator rejects the document up front with
// a `Resource limits for this query exceeded` GraphQL error (HTTP 200), OR the
// backend accepts it and then times out aggregating the result, which the edge
// surfaces as an HTTP 502/504 after the retries are exhausted. Both mean the
// same thing to a caller — "ask for less" — so callers narrow the query the
// same way for either signal.
const GATEWAY_TIMEOUT_STATUSES = new Set([502, 504]);

function isGatewayTimeoutStatus(status: unknown): boolean {
    return typeof status === 'number' && GATEWAY_TIMEOUT_STATUSES.has(status);
}

// True when a rejection means "this query was too expensive, retry a narrower
// one" — either the resource-limit GraphQL error or an exhausted 502/504.
export function isTooExpensive(err: unknown): boolean {
    const e = err as GraphQLError | undefined;
    return Boolean(e?.isResourceLimit || e?.isGatewayTimeout);
}

// GitHub's GraphQL API returns rate-limit failures as HTTP 200 with an `errors`
// array (type `RATE_LIMITED`), not an HTTP status — so axios never rejects and
// `err.response.status` is never 429/403. Centralise the check here: throw on any
// GraphQL error and mark rate-limit ones so the card handler rotates tokens
// instead of immediately rendering an error card.
export function assertNoGraphQLErrors(res: any, fallbackMessage: string): void {
    const errors = res?.data?.errors;
    if (Array.isArray(errors) && errors.length > 0) {
        const err: GraphQLError = new Error(errors[0].message || fallbackMessage);
        // GitHub reports GraphQL rate limiting two ways: type RATE_LIMITED, and
        // (once the quota is fully spent) a typeless error reading "API rate
        // limit already exceeded for user ID ...". Matching only the type missed
        // the second form, so token rotation never engaged during a real
        // exhaustion — exactly when it matters most.
        if (errors.some((e: any) => e?.type === 'RATE_LIMITED' || /rate limit/i.test(e?.message ?? ''))) {
            err.isRateLimit = true;
        }
        // "Resource limits for this query exceeded" — GitHub's cost estimator
        // rejecting the query document. For mega-contribution accounts a
        // combined query can trip it while each field alone stays under the
        // limit, so callers may retry with a split query.
        if (errors.some((e: any) => /resource limits/i.test(e?.message ?? ''))) {
            err.isResourceLimit = true;
        }
        throw err;
    }
}

// ---- per-instance concurrency gate ----
// A cold heavy account renders 5 cards at once (README embeds / the demo page
// load all five images simultaneously), each firing chunks of parallel
// per-year queries plus fallbacks — bursts of 25-40 concurrent GraphQL calls
// trip GitHub's SECONDARY rate limit (403 with points to spare; observed in
// production 2026-07-17). Capping concurrent GitHub calls per lambda instance
// keeps the burst shape polite: excess calls queue for a moment instead of
// turning into an hour of 403s. Fluid routes many requests onto one instance,
// so the gate covers cross-card and cross-request bursts alike.
const MAX_CONCURRENT_GITHUB_CALLS = 8;
let activeGithubCalls = 0;
const githubCallWaiters: Array<() => void> = [];

async function acquireGithubSlot(): Promise<void> {
    if (activeGithubCalls < MAX_CONCURRENT_GITHUB_CALLS) {
        activeGithubCalls += 1;
        return;
    }
    await new Promise<void>(resolve => githubCallWaiters.push(resolve));
}

function releaseGithubSlot(): void {
    const next = githubCallWaiters.shift();
    if (next) {
        // hand the slot straight to the next waiter — activeGithubCalls stays put
        next();
    } else {
        activeGithubCalls -= 1;
    }
}

export default async function request(header: any, data: any): Promise<any> {
    await acquireGithubSlot();
    try {
        if (process.env.VERCEL) {
            return await sendWithinDeadline(timeoutMs => rawRequest(header, data, timeoutMs));
        }
        return await rawRequest(header, data);
    } catch (err) {
        throw asGatewayTimeout(err, Boolean(process.env.VERCEL));
    } finally {
        releaseGithubSlot();
    }
}

// ---- Vercel deadline policy ----
// Production incident 2026-12-20: GitHub answers a too-expensive
// contributionsCollection query with a 502 after ~10s. retry-axios then
// re-sent the SAME heavy query up to 3 more times (no client timeout), so one
// call could ride ~46s — past the 30s maxDuration. The platform killed the
// function before the narrower-query fallbacks (isTooExpensive) or the
// data-cache stale rescue ever ran, nothing got cached, and the same accounts
// timed out on every view (544 timeouts / 7 days on the four
// contribution-based cards).
//
// On Vercel every GitHub call therefore:
// - gets a client timeout, capped by what's left of the request budget;
// - is retried at most once, and only after a FAST failure (a blip) — a slow
//   502/504/timeout means "too expensive", where re-sending the identical
//   query just burns the budget the narrower fallback needs;
// - refuses to start once the request budget is spent, so the caller's
//   stale rescue / error card answer inside the limit instead of a 30s kill.
// Off Vercel (Action / CLI, no duration limit) the old retry policy stays.
export const VERCEL_ATTEMPT_TIMEOUT_MS = 10 * 1000;
// Leave room under maxDuration (30s) for rendering, the KV write and the response.
export const VERCEL_REQUEST_HARD_STOP_MS = 26 * 1000;
// Below this much remaining budget a new attempt can't realistically finish.
const MIN_ATTEMPT_MS = 2 * 1000;
// A failure faster than this is treated as a transient blip worth one retry.
const FAST_FAILURE_MS = 4 * 1000;
const VERCEL_RETRY_DELAY_MS = 1000;

function isRetryableFailure(err: any): boolean {
    const status = err?.response?.status;
    if (typeof status === 'number') {
        // 429/401/403 are token problems — handleCard rotates tokens for those.
        return status >= 500 && status <= 599;
    }
    // No response: network error or our client timeout.
    return Boolean(err?.isAxiosError);
}

function deadlineExceeded(): GraphQLError {
    const err: GraphQLError = new Error('GitHub request skipped: request time budget exhausted');
    err.isDeadlineExceeded = true;
    return err;
}

async function sendWithinDeadline(send: (timeoutMs: number) => Promise<any>): Promise<any> {
    const startedAt = requestStartedAt() ?? Date.now();
    const remaining = (): number => VERCEL_REQUEST_HARD_STOP_MS - (Date.now() - startedAt);
    for (let attempt = 1; ; attempt++) {
        if (remaining() < MIN_ATTEMPT_MS) {
            throw deadlineExceeded();
        }
        const attemptStartedAt = Date.now();
        try {
            return await send(Math.min(VERCEL_ATTEMPT_TIMEOUT_MS, remaining()));
        } catch (err: any) {
            const fast = Date.now() - attemptStartedAt < FAST_FAILURE_MS;
            const canRetry =
                attempt === 1 &&
                fast &&
                isRetryableFailure(err) &&
                remaining() - VERCEL_RETRY_DELAY_MS >= MIN_ATTEMPT_MS;
            if (!canRetry) throw err;
            core.warning(
                `GitHub request failed fast (${err?.response?.status ?? err?.code ?? 'no response'}); retrying once`
            );
            await new Promise(resolve => setTimeout(resolve, VERCEL_RETRY_DELAY_MS));
        }
    }
}

// retry-axios retries 502/504 (noResponseRetries / httpMethodsToRetry) and, once
// those are spent, rejects with the raw AxiosError. On its own that error carries
// no classification, so callers would treat a timed-out heavy query as a hard
// failure instead of narrowing it. Flag the exhausted gateway timeout in place so
// the resource-limit fallbacks engage for it too, and rethrow the original error
// untouched otherwise — keeping `err.response` (and its 502/504 status) intact so
// incident logging that keys off the HTTP status stays searchable when a fallback
// doesn't rescue the timeout. Anything else (rate limits, 4xx, real network
// errors) is returned untouched.
function asGatewayTimeout(err: any, underDeadlinePolicy: boolean): any {
    const status = err?.response?.status;
    // A client timeout only means "too expensive" under the Vercel deadline
    // policy (~10s, matching GitHub's own cutoff). Off Vercel the 60s
    // timeout means a stalled connection, which keeps its old meaning: rethrow.
    if (err?.isAxiosError && (isGatewayTimeoutStatus(status) || (underDeadlinePolicy && isClientTimeout(err)))) {
        (err as GraphQLError).isGatewayTimeout = true;
    }
    return err;
}

// Our own Vercel-policy client timeout is the same signal as GitHub's 502
// after ~10s: the query is too heavy to finish in time — narrow it.
function isClientTimeout(err: any): boolean {
    return !err?.response && (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT');
}

// GET against GitHub's REST API. REST and GraphQL draw from SEPARATE hourly
// quotas per account — moving cheap lookups here keeps GraphQL points for the
// contributionsCollection queries that have no REST equivalent. Shares the
// per-instance concurrency gate and retry policy with the GraphQL path.
export async function restRequest(token: string, path: string, params?: Record<string, string | number>): Promise<any> {
    await acquireGithubSlot();
    try {
        if (process.env.VERCEL) {
            return await sendWithinDeadline(timeoutMs => rawRestRequest(token, path, params, timeoutMs));
        }
        return await rawRestRequest(token, path, params);
    } finally {
        releaseGithubSlot();
    }
}

// With timeoutMs set (Vercel), retries are owned by sendWithinDeadline and
// retry-axios is switched off; without it the original retry policy applies.
function rawRestRequest(
    token: string,
    path: string,
    params?: Record<string, string | number>,
    timeoutMs?: number
): AxiosPromise<any> {
    return axios({
        url: `https://api.github.com${path}`,
        method: 'get',
        headers: {
            'User-Agent': 'github-profile-summary-cards',
            Authorization: `bearer ${token}`,
            Accept: 'application/vnd.github+json'
        },
        params,
        // Vercel passes a budget-capped timeout; elsewhere the generous default.
        timeout: timeoutMs ?? GITHUB_REQUEST_TIMEOUT_MS,
        raxConfig: retryPolicy(timeoutMs === undefined)
    });
}

function rawRequest(header: any, data: any, timeoutMs?: number): AxiosPromise<any> {
    // GitHub's API requires a User-Agent header; without it the edge returns 502.
    // Callers can override via `header`, but we provide a sensible default.
    const headersWithUA = {'User-Agent': 'github-profile-summary-cards', ...header};
    return axios({
        url: 'https://api.github.com/graphql',
        method: 'post',
        headers: headersWithUA,
        data: data,
        // Vercel passes a budget-capped timeout; elsewhere the generous default.
        timeout: timeoutMs ?? GITHUB_REQUEST_TIMEOUT_MS,
        raxConfig: retryPolicy(timeoutMs === undefined, ['POST'])
    });
}

// retry-axios config: the original linear 3-retry policy off Vercel, or
// retries disabled when sendWithinDeadline owns the retry decision.
function retryPolicy(enabled: boolean, httpMethodsToRetry?: string[]): RetryConfig {
    if (!enabled) {
        return {retry: 0, noResponseRetries: 0};
    }
    return {
        retry: 3,
        noResponseRetries: 3,
        retryDelay: 1000,
        backoffType: 'linear',
        ...(httpMethodsToRetry ? {httpMethodsToRetry} : {}),
        onRetryAttempt: err => {
            const cfg = rax.getConfig(err);
            core.warning(err);
            core.warning(`Retry attempt #${cfg?.currentRetryAttempt}`);
        }
    };
}
