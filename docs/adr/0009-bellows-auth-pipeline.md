# 0009 — Bellows Auth Pipeline: All-Of Authz, Hooks Between Authn and Authz

**Status:** Proposed
**Date:** 2026-11-28
**Depends on:** ADR-0006 (`anvil-bellows`), ADR-0008 (composites)

## Context

`bellowsRoutes` runs each route as: body parser → authn + authz (one handler) → `postAuth` hooks → `@Middleware` → handler.

- `@Authz` is any-of: the first `"allow"` ends the cascade. A class-level `@Authz` that allows skips the method's own `@Authz`, so authorization can't be layered or carried in composites.
- Authz runs before any hook, so an `AuthzService` can't use state a hook establishes (e.g. a request-scoped context that repositories read).
- Authn and authz run in an un-awaited async function. An error thrown by `identify()` or `authorize()` never reaches Express's error handling.

## Decision

### Authz is all-of

`AuthzDecision` is `"allow" | "deny"`. Every service in a route's `authz` list (class-level first, then method-level) must return `"allow"`. The first `"deny"` responds 403 and later services aren't consulted. `"next"` is removed.

### Pipeline order

```
body parser → authn → postAuthn hooks → authz → @Middleware → handler
```

`BellowsHooks.postAuth` is renamed `postAuthn`. Its hooks run after authn succeeds (or when the route declares no authn) and before authz, so `authorize()` runs inside whatever they set up. They see `res.locals.user`.

### Errors

An error thrown, or a rejected promise, from `identify()` or `authorize()` is passed to `next(err)`, and so reaches `errorHandler` or the consumer's own error middleware. The 401 and 403 responses for "not identified" and `"deny"` are unchanged.

## Consequences

- Class-level and method-level `@Authz` are both enforced, and a composite can carry `@Authz` (ADR-0008) without bypassing a route's own.
- An `AuthzService` can throw the consumer's own HTTP errors (custom status, message) instead of the fixed 403 body.
- Breaking for 0.0.x consumers, at compile time:
  - services returning `"next"` don't type-check;
  - `postAuth` doesn't type-check.
  Both force a review rather than a silent change.
- A `postAuthn` hook now runs for requests that authz then denies.
- Runtime only: no codegen, IR or OpenAPI change.

## Alternatives considered

- **A separate `@Guard` kind with all-of semantics.** Two decorators for one concept, and `@Authz` keeps its bypass.
- **Opening the request scope inside `identify()`.** `identify()` returns a value and can't wrap the rest of the chain. Setting async context there doesn't reliably carry past its awaits.
- **Keeping the `postAuth` name at the new position.** Silently changes when existing hooks run relative to authz.
- **Keeping `"next"` as an abstain.** Under all-of, an inapplicable check returns `"allow"`, so `"next"` adds a third state that means the same thing.
