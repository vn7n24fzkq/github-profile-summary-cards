import request, {assertNoGraphQLErrors, isTooExpensive} from '../utils/request';
import {withDataCache} from '../utils/data-cache';

export class ProfuctiveTime {
    productiveDate: Date[] = [];

    public addProductiveDate(date: Date) {
        this.productiveDate.push(date);
    }
}

const userIdFetcher = (token: string, variables: any) => {
    return request(
        {
            Authorization: `bearer ${token}`
        },
        {
            query: `
      query getUserId($login: String!) {
        user(login: $login) {
            id
        }
      }
     `,
            variables
        }
    );
};

// We use the authored datetime to calculate productive time: committedDate is
// rewritten by squash/rebase merges (it becomes the merge-click time), while
// authoredDate keeps the moment the code was actually written.
//
// The contributionsCollection window is pinned to the same since/until range
// as the history sampling. Two reasons: the repo list should be "repos with
// commits in the sampled window" (the default trailing-year window listed
// repos with no commits in the window at all), and the trailing-year
// collection is what GitHub's cost estimator rejects for very active accounts
// ("Resource limits for this query exceeded") — the short window passes.
const fetcher = (token: string, variables: any) => {
    return request(
        {
            Authorization: `bearer ${token}`
        },
        {
            query: `
      query ProductiveTime($login: String!,$userId: ID!,$until: GitTimestamp!,$since: GitTimestamp!,$from: DateTime!,$to: DateTime!,$maxRepos: Int!,$perRepo: Int!) {
        user(login: $login) {
          contributionsCollection(from: $from, to: $to){
            commitContributionsByRepository(maxRepositories: $maxRepos) {
              repository {
                defaultBranchRef {
                  target {
                    ... on Commit {
                      history(first: $perRepo,since: $since,until: $until,author:{id:$userId}) {
                        edges {
                          node {
                            message
                            author{
                              email
                            }
                            authoredDate
                          }
                        }
                      }
                    }
                  }
                }
                name
                nameWithOwner
              }
            }
          }
        }
      }
     `,
            variables
        }
    );
};

// Query shape: 50 repos x 50 commits each is the full sample. For very active
// accounts GitHub can't aggregate that inside its ~10s window and answers 502
// (or the client timeout fires) — production 2026-12-20 showed exactly that on
// this card, and unlike the other contribution cards it had no narrower
// fallback, so the render could only fail. The narrow shape samples fewer repos
// and commits; the hour histogram stays representative while the query cost
// drops ~6x.
export const PRODUCTIVE_TIME_FULL_SHAPE = {maxRepos: 50, perRepo: 50};
export const PRODUCTIVE_TIME_NARROW_SHAPE = {maxRepos: 20, perRepo: 20};

// get productive time
export async function getProductiveTime(
    username: string,
    until: string,
    since: string,
    token: string,
    excludeRepos: Array<string> = []
): Promise<ProfuctiveTime> {
    // The key deliberately excludes the since/until window: it shifts at every
    // UTC midnight, and a date-bearing key made yesterday's stale copy
    // unreachable — the rate-limit stale rescue every other card relies on
    // never fired for productive-time. The window is always "trailing year to
    // today", so a stable key serves data at most one day off — invisible on a
    // year-long hour histogram. Freshness is governed by freshSeconds as usual.
    // excludeRepos stays out of the key too: dates are cached grouped per
    // repository and the filter runs after the cache, so one shared entry
    // serves every exclude_repos combination.
    // v5: grouped-by-repo payload (v4 was a flat date array, v3 had the window).
    const repoGroups = await withDataCache(`v5:pt:${username.toLowerCase()}`, async () => {
        const userIdResponse = await userIdFetcher(token, {
            login: username
        });

        // assertNoGraphQLErrors flags rate-limit errors (isRateLimit), which
        // handleCard's token rotation keys on. A plain `throw Error(message)`
        // here made the first rate-limited token fatal: productive-time showed
        // the error card while every other card rotated to a healthy token.
        assertNoGraphQLErrors(userIdResponse, 'GetProductiveTime failed');

        const userId = userIdResponse.data.data.user.id;
        const variables = {
            login: username,
            userId: userId,
            until: until,
            since: since,
            from: since,
            to: until
        };
        let res: any;
        try {
            res = await fetcher(token, {...variables, ...PRODUCTIVE_TIME_FULL_SHAPE});
            assertNoGraphQLErrors(res, 'GetProductiveTime failed');
        } catch (err) {
            if (!isTooExpensive(err)) throw err;
            // Too heavy for GitHub (resource limit, 502/504 or client
            // timeout): retry once with the narrow sample.
            res = await fetcher(token, {...variables, ...PRODUCTIVE_TIME_NARROW_SHAPE});
            assertNoGraphQLErrors(res, 'GetProductiveTime (narrow) failed');
        }

        const groups: Array<{name: string; nameWithOwner: string; dates: Date[]}> = [];
        res.data.data.user.contributionsCollection.commitContributionsByRepository.forEach(
            (node: {
                repository: {
                    defaultBranchRef: {target: {history: {edges: any[]}}} | null;
                    name: string;
                    nameWithOwner: string;
                };
            }) => {
                if (node.repository.defaultBranchRef != null) {
                    const dates: Date[] = [];
                    node.repository.defaultBranchRef.target.history.edges.forEach(edge => {
                        dates.push(edge.node.authoredDate);
                    });
                    groups.push({
                        name: node.repository.name,
                        nameWithOwner: node.repository.nameWithOwner,
                        dates: dates
                    });
                }
            }
        );
        return groups;
    });

    const productiveTime = new ProfuctiveTime();
    repoGroups.forEach(group => {
        // Same matching rules as the language cards: case-insensitive on the
        // bare repo name or the owner/repo form.
        if (
            excludeRepos.includes((group.name ?? '').toLowerCase()) ||
            excludeRepos.includes((group.nameWithOwner ?? '').toLowerCase())
        ) {
            return;
        }
        group.dates.forEach(date => productiveTime.addProductiveDate(date));
    });
    return productiveTime;
}
