# State machines in into-md

into-md has no explicit state machine. The behaviors below are the phases the CLI actually moves through. This file is the inventory: states, invariants, transition tables, the invalid states the code could reach, and what was fixed.

The models are hand-written XState v6 estimates, checked with the Stately skill at <https://github.com/statelyai/skills/tree/main/skills/stately> (`stately-native-check` 0.1.0-spike, XState 6.0.0-beta.3). Nothing was saved to Stately. There is no diagram link. To open a machine in the Stately editor, sign in and import the JSON at the bottom of this file.

- Claude Code: `/mcp`, then authenticate `stately`.
- Codex: `codex mcp login stately`.

Three kinds of evidence stay separate. A source estimate is a reading of the TypeScript. A model-check result is a count quoted from `check-report.json`. An application test is a Bun test that ran against the CLI modules. A model trace is not an application test.

Checker inputs and `leads.md` live under `docs/handoffs/state-machines-handoff/`. That directory matches `.gitignore`'s `*-handoff/` rule, so it is not in the commit. The machines at the bottom of this file are the importable copies.

## Coverage

Swept: `src/index.ts`, `src/fetcher.ts`, `src/auto-detect.ts`, `src/extractor.ts`, `src/converter.ts`, `src/images.ts`, `src/tables.ts`, `src/metadata.ts`, `src/cache.ts`, `src/utils.ts`, `website/index.tsx`, `alchemy.run.ts`.

Not machines: extractor, images, tables, utils, metadata, the landing page, and `alchemy.run.ts`. They have no phase that survives a call. Auto-detect is a pure decision used by the strategy machine. The frontmatter merge in `src/index.ts` can drop an undefined metadata field over a parsed body field on a single call. That is a fresh-call merge, and it is not fixed here.

## Ranked machines

| Rank | Machine | What was wrong | Verdict |
| --- | --- | --- | --- |
| 1 | Cache publication | Identity, lost update, write failure, freshness | Confirmed, fixed. Model holds after the fix. |
| 2 | HTTP attempt timer | Timer armed before the cookies read | Confirmed, fixed. Model holds after the fix. |
| 3 | Render-strategy reuse | None found | Model holds. Application tests already covered it. |
| 4 | Browser install retry | None found | Model holds. One retry is the contract. |
| 5 | CLI strategy latch | None found | Cleared from source. One resolution per fetch. |
| 6 | Turndown lazy singletons | None found | Cleared from source. The conversion is synchronous. |

## Issue groups

These are the two groups of fixes. GitHub issues were not opened: this agent's GitHub CLI is read-only.

1. Cache publication (`src/cache.ts`, `orchestrateFetch` in `src/fetcher.ts`). One cache file mixed anonymous and cookied pages, mixed user agents, let an earlier fetch replace a later one, dropped a finished page when the write threw, and judged freshness from file modification time. Highest impact: the wrong page, including an authenticated page served anonymously.
2. HTTP attempt timer (`fetchWithHttp`). A missing cookies file threw after the timeout was armed, so the process could stay alive until the timeout (30s by default).

## 1. Cache publication

Two `fetchPage` calls for one URL share one cache file. Caller A is anonymous. Caller B sends cookies. A custom user agent is the same kind of key split and is not a third region in the model.

### States

Each caller: `idle` → `lookup` → (`delivered` on hit, or `fetching` → `writing` → `delivered`). `failed` is in the bug model only: a write error used to skip the return.

Shared slot: empty, or holding one generation, one owner (`anon` or `authed`), and the newest generation ever stored.

### Transitions

| From | Event | To | Code |
| --- | --- | --- | --- |
| start of fetch | parse cookies, build the key, read | hit or miss | `src/fetcher.ts:589-595`, `src/cache.ts:98-136` |
| miss | stamp the start time, fetch | writing | `src/fetcher.ts:597-598` |
| writing | existing `fetchedAt` is greater or equal | delivered, slot unchanged | `src/cache.ts:162-168` |
| writing | this start is strictly later | replace via temp file + rename, delivered | `src/cache.ts:169-172` |
| writing | mkdir, write, or rename throws | delivered, slot unchanged, stderr warning | `src/fetcher.ts:629-631` |
| read | `fetchedAt + ttl` is in the past, or version/url mismatch, or the file does not parse | miss | `src/cache.ts:117-130`, `src/cache.ts:188-198` |

The key is the URL plus raw, exclude, stripLinks, and encoding. `userAgent` is added only when the caller set one, so the default user agent still shares the previous key. Cookies are hashed from each record's domain, path, expiry, secure flag, name, and value, in file order, not from the `Cookie` header alone. The order is kept because the header sends records in that order. The cookie value is not written into the filename or the JSON. An empty cookie list is left out. Entries written before that identity (`cacheVersion` 3) are misses.

Reads and writes of one file share a lock (`${target}.lock`, exclusive create, 10 second wait, 30 second stale). A lock that has disappeared when it is statted is retried without being unlinked. A stale lock is removed by one reclaimer at a time, and a caller deletes the lock only when it still contains that caller's token. If writing the token fails, the caller that created the lock removes it at once. A missing file or a lock error on read is a cache miss.

### Invariants

- An anonymous fetch is never served a page fetched with cookies.
- A cookied fetch is never served an anonymous page.
- A slower earlier response does not replace an entry written by a later start. Equal start timestamps keep the entry already stored.
- A stored page has an owner exactly when it has a generation.
- The slot starts empty.
- Once a page has been fetched, a cache write failure still returns that page.
- Neither caller gets stuck before a hit, a delivery, or a failed write.

### Invalid states the old code could reach

Source estimate, then the model, then the test.

- Shared slot for two identities. `buildCachePath` hashed the URL and the extraction options, and the extraction options omitted cookies and the user agent. Two callers of the same URL could read each other's page for up to the TTL. Model counterexample (`run_948af63d56bcf854d9957850`): `A_START → B_START → B_MISS → B_FETCHED → B_PUBLISH → A_HIT` leaves A having seen the authenticated page. The reverse path leaves B having seen the anonymous page. Application tests: changing `--user-agent` fetches twice and the third call hits; anonymous then cookies fetches twice; cookies then anonymous fetches twice.
- Lost update. Both callers missed, both wrote, and the write replaced the file with no `fetchedAt` comparison. The model stamps a generation when the response is ready and the counterexample is `A_START → A_MISS → A_FETCHED → B_START → B_MISS → B_FETCHED → B_PUBLISH → A_PUBLISH`, after which the stored generation is older than the newest one stored. The application stamps `startedAt` before the fetch, not at write time, so the slower earlier start cannot look newer. The test starts the "Newer" fetch second, lets the "Older" fetch finish last, and the cache keeps "Newer".
- Write failure dropped the page. `writeToCache` was not caught, so `mkdir` or `writeFile` throwing skipped the return. The model path is `A_START → A_MISS → A_FETCHED → A_WRITE_FAIL → A_SETTLE` (and the same for B), which never reached `delivered`. The test points the cache directory at a file. The page is returned and stderr includes `Warning: could not cache the page:`.
- Freshness followed the file's modification time while the bytes carried `fetchedAt`. A reader could observe an old `fetchedAt` beside a new mtime if `readFile` and `stat` straddled a replace. The reader now uses `fetchedAt` from the bytes it just parsed. The unit test writes an entry, backdates `fetchedAt` by two hours, and expects a miss at a one-hour TTL. That test constructs the split. The race itself was not won in a stress test. The lock and the single `readFile` remove that window.

### Checker

Bug model, `run_948af63d56bcf854d9957850`: 49 configurations, 116 steps. Broken: `AnonNeverSeesAuthed`, `AuthedNeverSeesAnon`, `NewerEntryStays`, `AnonymousPageSurvivesWriteFailure`, `AuthenticatedPageSurvivesWriteFailure`. Holds: `OwnerMatchesBytes`, `StartsEmpty`, `NoDeadEnds`.

Fixed model, `run_a478ec23ddc2d14d878fac38`: 43 configurations, 84 steps. All eight rules hold. `stately-check compare` reports those five as fixed and the three that held as still holding. Every guarded transition in that run has a source citation.

The fixed model keeps one slot and refuses a hit unless the owner matches. That is the same separation as putting cookies and the user agent in the key. It publishes only when its generation is newer. A write failure delivers the caller's own page and leaves the slot unchanged. `bothSettled` is a checking device: the settle self-loop is enabled only after both callers have delivered, so one caller's loop is not a fair loop while the other is still writing. The application has no settle event. Terminal `type: final` states inside a parallel region were not treated as final by this checker, which is why the models use an explicit settle step.

`record-app-checks` was not run. The Bun tests were not mapped onto model traces, and a trace was not invented to fill that gap.

## 2. HTTP attempt timer

Two attempts, each with its own timer. The process can exit only when both attempts are finished and no timer is armed.

### States

Each attempt: `idle` → `readingCookies` → `requesting` → `done`, or `readingCookies` → `cookiesFailed` → `failed`. `failedPending` is the bug state: cookies failed while the timer is still armed.

### Transitions

| From | Event | To | Code |
| --- | --- | --- | --- |
| idle | start | reading cookies | `src/fetcher.ts:589` |
| reading cookies | file missing | throw, no timer | `src/fetcher.ts:151-155` |
| cookies ok, cache miss | arm timer, fetch | requesting | `src/fetcher.ts:181-184` |
| requesting | response, throw, or abort | clear timer | `src/fetcher.ts:244-246` |

`parseCookiesFile` runs in `orchestrateFetch` before `setTimeout`. The timer exists only for the `fetch` call and is cleared in `finally`.

### Invariants

- A cookies failure does not leave a timer armed.
- A request failure clears the timer.
- The process can exit.
- No dead ends.

### Invalid state the old code could reach

`fetchWithHttp` armed the timer and then read the cookies file. The throw happened outside the `try`/`finally` that called `clearTimeout`. The CLI printed the cookies error and the process stayed alive until the timeout. The model path (`run_f2420c3e2b0c70ca550a36bf`) is `A_START → A_COOKIES_FAIL`, ending in `failedPending` with `timerA` true.

The application test requests a missing cookies file and asserts the thrown message matches `Unable to read cookies file` and that no `setTimeout` handle is left pending.

### Checker

Bug model, `run_f2420c3e2b0c70ca550a36bf`: 128 configurations, 537 steps. `NoArmedTimerAfterCookiesFail` broken. `RequestFailureClearsTimer`, `ProcessCanExit`, and `NoDeadEnds` hold.

Fixed model, `run_dc197db583492a3253c78f83`: 50 configurations, 201 steps. All four rules hold. Compare reports `NoArmedTimerAfterCookiesFail` as fixed and the other three as still holding. The fixed model arms the timer on `COOKIES_OK` instead of on `START`.

## 3. Render-strategy reuse

`CACHEABLE_STRATEGIES` at `src/fetcher.ts:374-381`. `--no-js` (static) reuses `static` and `markdown` and rejects `headless`. `--js` (headless) reuses only `headless`. Auto reuses any stored strategy. A mismatch returns null at `src/fetcher.ts:401-407` and the fetch runs again.

Model `run_aea24dc047ae9eb46c2abb7b`: 21 configurations, 27 steps. All six rules hold: `HeadlessRejectsStatic`, `HeadlessRejectsMarkdown`, `StaticRejectsHeadless`, `AutoReusesHeadless`, `StaticReusesMarkdown`, `NoDeadEnds`. The same table is covered by `src/fetcher.test.ts` ("cache reuse under forced modes"). No code change.

## 4. Browser install retry

`launchBrowser` at `src/fetcher.ts:317-326` launches once, and on failure calls `offerBrowserInstall`. Decline, a non-TTY stdin, or `CI` throws at `src/fetcher.ts:329-331` and `src/fetcher.ts:346-348` before the second launch. Accepting installs, then launches a second time. There is no third launch. The comment at `src/fetcher.ts:313-316` says every launch failure is treated as missing binaries. That is the contract.

`fetchWithBrowser` assigns `browser` only after launch resolves and closes it in `finally` (`src/fetcher.ts:305-307`). A launch throw does not capture a browser.

Model `run_54c1bbcbd3540bc935ba3159`: 10 configurations, 9 steps. `AtMostOneRetry`, `DeclineDoesNotLaunch`, `RetryCanSucceed`, and `NoDeadEnds` hold. No code change.

## 5 and 6. Cleared without a model

CLI strategy latch. `src/index.ts` records the strategy once. `orchestrateFetch` reports `result.strategy` and returns that same value (`src/fetcher.ts:599` and `src/fetcher.ts:641`). A second resolution is the same strategy.

Turndown singletons. `turndown()` in `src/converter.ts` is synchronous, with no await between taking the service and using it. Two calls cannot interleave on one thread.

Also cleared: exclude selectors are applied on the extraction that is returned, and `noCache` is consulted before the cache options object, so a contradictory `cache.enabled` does not resurrect the cache (`src/fetcher.ts:389-391` and `src/fetcher.ts:614`).

## Questions left open

- Q1. `waitForLoadState("networkidle")` catches every rejection, not only a timeout (`src/fetcher.ts:293-299`). After a successful `goto`, `page.content()` still has to succeed and `finally` closes the browser. A non-timeout rejection that leaves the page readable was not found. Not confirmed.
- Q2. A torn JSON file that still parses as a different page was not reproduced. Invalid JSON is a cache miss (`src/cache.ts:196-198`). The write now goes to a temp file and `rename`s it into place (`src/cache.ts:169-172`).
- Q3. Two processes can both enter `offerBrowserInstall`. The browser model is one attempt. Not traced as a user-visible invalid state.

## Importable machines

XState v6 object configs. Paste one into the Stately editor after signing in. The bug machines are the estimates of the code before this change. The fixed machines are the estimates of the code after it. Rules, guards, and actions live in the gitignored handoff next to these files; the invariants above are the rules that were checked.

### Cache publication, before

```json
{
  "id": "cachePublication",
  "type": "parallel",
  "states": {
    "callerA": {
      "initial": "idle",
      "states": {
        "idle": {
          "on": { "A_START": { "target": "lookup" } }
        },
        "lookup": {
          "on": {
            "A_HIT": {
              "target": "delivered",
              "guard": "aHit",
              "actions": [{ "type": "deliverA" }]
            },
            "A_MISS": { "target": "fetching", "guard": "aMiss" }
          }
        },
        "fetching": {
          "on": {
            "A_FETCHED": {
              "target": "writing",
              "actions": [{ "type": "stampA" }]
            }
          }
        },
        "writing": {
          "on": {
            "A_PUBLISH": {
              "target": "delivered",
              "actions": [{ "type": "publishA" }]
            },
            "A_WRITE_FAIL": { "target": "failed" }
          }
        },
        "delivered": {
          "on": { "A_SETTLE": { "target": "delivered" } }
        },
        "failed": {
          "on": { "A_SETTLE": { "target": "failed" } }
        }
      }
    },
    "callerB": {
      "initial": "idle",
      "states": {
        "idle": {
          "on": { "B_START": { "target": "lookup" } }
        },
        "lookup": {
          "on": {
            "B_HIT": {
              "target": "delivered",
              "guard": "bHit",
              "actions": [{ "type": "deliverB" }]
            },
            "B_MISS": { "target": "fetching", "guard": "bMiss" }
          }
        },
        "fetching": {
          "on": {
            "B_FETCHED": {
              "target": "writing",
              "actions": [{ "type": "stampB" }]
            }
          }
        },
        "writing": {
          "on": {
            "B_PUBLISH": {
              "target": "delivered",
              "actions": [{ "type": "publishB" }]
            },
            "B_WRITE_FAIL": { "target": "failed" }
          }
        },
        "delivered": {
          "on": { "B_SETTLE": { "target": "delivered" } }
        },
        "failed": {
          "on": { "B_SETTLE": { "target": "failed" } }
        }
      }
    }
  }
}
```

### Cache publication, after

```json
{
  "id": "cachePublication",
  "type": "parallel",
  "states": {
    "callerA": {
      "initial": "idle",
      "states": {
        "idle": {
          "on": { "A_START": { "target": "lookup" } }
        },
        "lookup": {
          "on": {
            "A_HIT": {
              "target": "delivered",
              "guard": "aHit",
              "actions": [{ "type": "deliverA" }]
            },
            "A_MISS": { "target": "fetching", "guard": "aMiss" }
          }
        },
        "fetching": {
          "on": {
            "A_FETCHED": {
              "target": "writing",
              "actions": [{ "type": "stampA" }]
            }
          }
        },
        "writing": {
          "on": {
            "A_PUBLISH": {
              "target": "delivered",
              "actions": [{ "type": "publishA" }]
            },
            "A_WRITE_FAIL": {
              "target": "delivered",
              "actions": [{ "type": "deliverOwnA" }]
            }
          }
        },
        "delivered": {
          "on": {
            "A_SETTLE": {
              "target": "delivered",
              "guard": "bothSettled"
            }
          }
        },
        "failed": {
          "on": { "A_SETTLE": { "target": "failed" } }
        }
      }
    },
    "callerB": {
      "initial": "idle",
      "states": {
        "idle": {
          "on": { "B_START": { "target": "lookup" } }
        },
        "lookup": {
          "on": {
            "B_HIT": {
              "target": "delivered",
              "guard": "bHit",
              "actions": [{ "type": "deliverB" }]
            },
            "B_MISS": { "target": "fetching", "guard": "bMiss" }
          }
        },
        "fetching": {
          "on": {
            "B_FETCHED": {
              "target": "writing",
              "actions": [{ "type": "stampB" }]
            }
          }
        },
        "writing": {
          "on": {
            "B_PUBLISH": {
              "target": "delivered",
              "actions": [{ "type": "publishB" }]
            },
            "B_WRITE_FAIL": {
              "target": "delivered",
              "actions": [{ "type": "deliverOwnB" }]
            }
          }
        },
        "delivered": {
          "on": {
            "B_SETTLE": {
              "target": "delivered",
              "guard": "bothSettled"
            }
          }
        },
        "failed": {
          "on": { "B_SETTLE": { "target": "failed" } }
        }
      }
    }
  }
}
```

### HTTP attempt timer, before

```json
{
  "id": "httpAttempts",
  "type": "parallel",
  "states": {
    "attemptA": {
      "initial": "idle",
      "states": {
        "idle": {
          "on": {
            "A_START": {
              "target": "readingCookies",
              "actions": [{ "type": "armA" }]
            }
          }
        },
        "readingCookies": {
          "on": {
            "A_COOKIES_OK": { "target": "requesting" },
            "A_COOKIES_FAIL": { "target": "cookiesFailed" },
            "A_TIMEOUT": {
              "target": "readingCookies",
              "guard": "timerAOn",
              "actions": [{ "type": "clearA" }]
            }
          }
        },
        "cookiesFailed": {
          "always": [
            { "guard": "timerAOn", "target": "failedPending" },
            { "target": "failed" }
          ]
        },
        "requesting": {
          "on": {
            "A_RESPONSE_OK": {
              "target": "succeeded",
              "actions": [{ "type": "clearA" }]
            },
            "A_RESPONSE_FAIL": {
              "target": "failed",
              "actions": [{ "type": "clearA" }]
            },
            "A_TIMEOUT": {
              "target": "failed",
              "guard": "timerAOn",
              "actions": [{ "type": "clearA" }]
            }
          }
        },
        "failedPending": {
          "on": {
            "A_TIMEOUT": {
              "target": "failed",
              "actions": [{ "type": "clearA" }]
            }
          }
        },
        "failed": {
          "on": { "A_SETTLE": { "target": "failed" } }
        },
        "succeeded": {
          "on": { "A_SETTLE": { "target": "succeeded" } }
        }
      }
    },
    "attemptB": {
      "initial": "idle",
      "states": {
        "idle": {
          "on": {
            "B_START": {
              "target": "readingCookies",
              "actions": [{ "type": "armB" }]
            }
          }
        },
        "readingCookies": {
          "on": {
            "B_COOKIES_OK": { "target": "requesting" },
            "B_COOKIES_FAIL": { "target": "cookiesFailed" },
            "B_TIMEOUT": {
              "target": "readingCookies",
              "guard": "timerBOn",
              "actions": [{ "type": "clearB" }]
            }
          }
        },
        "cookiesFailed": {
          "always": [
            { "guard": "timerBOn", "target": "failedPending" },
            { "target": "failed" }
          ]
        },
        "requesting": {
          "on": {
            "B_RESPONSE_OK": {
              "target": "succeeded",
              "actions": [{ "type": "clearB" }]
            },
            "B_RESPONSE_FAIL": {
              "target": "failed",
              "actions": [{ "type": "clearB" }]
            },
            "B_TIMEOUT": {
              "target": "failed",
              "guard": "timerBOn",
              "actions": [{ "type": "clearB" }]
            }
          }
        },
        "failedPending": {
          "on": {
            "B_TIMEOUT": {
              "target": "failed",
              "actions": [{ "type": "clearB" }]
            }
          }
        },
        "failed": {
          "on": { "B_SETTLE": { "target": "failed" } }
        },
        "succeeded": {
          "on": { "B_SETTLE": { "target": "succeeded" } }
        }
      }
    },
    "process": {
      "initial": "running",
      "states": {
        "running": {
          "on": {
            "EXIT": { "target": "exited", "guard": "timersClear" }
          }
        },
        "exited": {
          "on": { "EXIT": { "target": "exited" } }
        }
      }
    }
  }
}
```

### HTTP attempt timer, after

```json
{
  "id": "httpAttempts",
  "type": "parallel",
  "states": {
    "attemptA": {
      "initial": "idle",
      "states": {
        "idle": {
          "on": {
            "A_START": { "target": "readingCookies" }
          }
        },
        "readingCookies": {
          "on": {
            "A_COOKIES_OK": {
              "target": "requesting",
              "actions": [{ "type": "armA" }]
            },
            "A_COOKIES_FAIL": { "target": "cookiesFailed" },
            "A_TIMEOUT": {
              "target": "readingCookies",
              "guard": "timerAOn",
              "actions": [{ "type": "clearA" }]
            }
          }
        },
        "cookiesFailed": {
          "always": [
            { "guard": "timerAOn", "target": "failedPending" },
            { "target": "failed" }
          ]
        },
        "requesting": {
          "on": {
            "A_RESPONSE_OK": {
              "target": "succeeded",
              "actions": [{ "type": "clearA" }]
            },
            "A_RESPONSE_FAIL": {
              "target": "failed",
              "actions": [{ "type": "clearA" }]
            },
            "A_TIMEOUT": {
              "target": "failed",
              "guard": "timerAOn",
              "actions": [{ "type": "clearA" }]
            }
          }
        },
        "failedPending": {
          "on": {
            "A_TIMEOUT": {
              "target": "failed",
              "actions": [{ "type": "clearA" }]
            }
          }
        },
        "failed": {
          "on": { "A_SETTLE": { "target": "failed" } }
        },
        "succeeded": {
          "on": { "A_SETTLE": { "target": "succeeded" } }
        }
      }
    },
    "attemptB": {
      "initial": "idle",
      "states": {
        "idle": {
          "on": {
            "B_START": { "target": "readingCookies" }
          }
        },
        "readingCookies": {
          "on": {
            "B_COOKIES_OK": {
              "target": "requesting",
              "actions": [{ "type": "armB" }]
            },
            "B_COOKIES_FAIL": { "target": "cookiesFailed" },
            "B_TIMEOUT": {
              "target": "readingCookies",
              "guard": "timerBOn",
              "actions": [{ "type": "clearB" }]
            }
          }
        },
        "cookiesFailed": {
          "always": [
            { "guard": "timerBOn", "target": "failedPending" },
            { "target": "failed" }
          ]
        },
        "requesting": {
          "on": {
            "B_RESPONSE_OK": {
              "target": "succeeded",
              "actions": [{ "type": "clearB" }]
            },
            "B_RESPONSE_FAIL": {
              "target": "failed",
              "actions": [{ "type": "clearB" }]
            },
            "B_TIMEOUT": {
              "target": "failed",
              "guard": "timerBOn",
              "actions": [{ "type": "clearB" }]
            }
          }
        },
        "failedPending": {
          "on": {
            "B_TIMEOUT": {
              "target": "failed",
              "actions": [{ "type": "clearB" }]
            }
          }
        },
        "failed": {
          "on": { "B_SETTLE": { "target": "failed" } }
        },
        "succeeded": {
          "on": { "B_SETTLE": { "target": "succeeded" } }
        }
      }
    },
    "process": {
      "initial": "running",
      "states": {
        "running": {
          "on": {
            "EXIT": { "target": "exited", "guard": "timersClear" }
          }
        },
        "exited": {
          "on": { "EXIT": { "target": "exited" } }
        }
      }
    }
  }
}
```

### Render-strategy reuse

```json
{
  "id": "cacheReuse",
  "initial": "choosing",
  "states": {
    "choosing": {
      "on": {
        "USE_AUTO": { "target": "choosing", "actions": [{ "type": "modeAuto" }] },
        "USE_STATIC": { "target": "choosing", "actions": [{ "type": "modeStatic" }] },
        "USE_HEADLESS": { "target": "choosing", "actions": [{ "type": "modeHeadless" }] },
        "SEED_STATIC": { "target": "stored", "actions": [{ "type": "setStatic" }] },
        "SEED_HEADLESS": { "target": "stored", "actions": [{ "type": "setHeadless" }] },
        "SEED_MARKDOWN": { "target": "stored", "actions": [{ "type": "setMarkdown" }] }
      }
    },
    "stored": {
      "on": {
        "READ": [
          { "target": "hit", "guard": "reusable" },
          { "target": "refetch", "guard": "notReusable" }
        ]
      }
    },
    "hit": { "type": "final" },
    "refetch": { "type": "final" }
  }
}
```

### Browser install retry

```json
{
  "id": "browserInstall",
  "initial": "idle",
  "states": {
    "idle": {
      "on": {
        "LAUNCH": {
          "target": "launching",
          "actions": [{ "type": "countLaunch" }]
        }
      }
    },
    "launching": {
      "on": {
        "LAUNCH_OK": { "target": "ready" },
        "LAUNCH_FAIL": { "target": "prompting" }
      }
    },
    "prompting": {
      "on": {
        "ACCEPT": { "target": "installing" },
        "DECLINE": {
          "target": "failed",
          "actions": [{ "type": "markDeclined" }]
        }
      }
    },
    "installing": {
      "on": {
        "INSTALL_OK": {
          "target": "relaunching",
          "actions": [{ "type": "countLaunch" }]
        },
        "INSTALL_FAIL": { "target": "failed" }
      }
    },
    "relaunching": {
      "on": {
        "LAUNCH_OK": { "target": "ready" },
        "LAUNCH_FAIL": { "target": "failed" }
      }
    },
    "ready": { "type": "final" },
    "failed": { "type": "final" }
  }
}
```
