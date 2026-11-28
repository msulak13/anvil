import express, {
  Router,
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import type { AuthnService, AuthzService } from "./authz.js";
import { errorHandler } from "./errors.js";

declare global {
  namespace Express {
    interface Request {
      /** Raw request body bytes, captured by the body parser `bellowsRoutes`
       *  mounts for any route declaring a `RawBody` param. */
      rawBody?: Buffer;
    }
  }
}

export interface RouteDefinition {
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  path: string;
  /**
   * Which body parser to mount for this route, derived by codegen from its
   * `Body<S>`/`FormBody<S>`/`RawBody`/two-arg `Body<S, C>` params: `"json"`
   * or `"urlencoded"` populate `req.body` via Express's built-in parsers,
   * `"raw"` leaves `req.body` as the raw `Buffer` (no parsed param declared
   * alongside `RawBody`), and the `{ kind: "codec", ... }` form — from
   * `Body<S, C>` — mounts `express.raw()` scoped to `contentType` and
   * replaces `req.body` with `decode()`'s result before the handler's
   * `S.safeParse(req.body)` runs. All variants also capture the exact wire
   * bytes into `req.rawBody`. Absent when the route declares none of those
   * params — unaffected, as before.
   */
  bodyParser?:
    | "json"
    | "urlencoded"
    | "raw"
    | {
        kind: "codec";
        contentType: string;
        decode: (raw: Buffer) => unknown;
      };
  /**
   * Ordered authentication cascade from `@Authn(...)` decorators (class-level
   * first, then method-level). The first service whose `identify()` returns
   * `identified: true` wins and its `user` becomes `res.locals.user`. When
   * this is non-empty and none identify the requester, the route fails
   * closed with 401 — undeclared (empty/absent) means no authn check runs.
   */
  authn?: AuthnService[];
  /**
   * Authorization checks from `@Authz(...)` decorators (class-level first,
   * then method-level), run after authn and the `postAuthn` hooks. Every
   * service must return `"allow"`; the first `"deny"` responds 403 and later
   * services aren't consulted. Undeclared means no authz check runs.
   */
  authz?: AuthzService[];
  /**
   * Ordered middleware run after authz and before `handler`, from
   * `@Middleware(...)` decorators (class-level first, then method-level). A
   * middleware that doesn't call `next()` short-circuits the request —
   * standard Express semantics.
   */
  middleware?: RequestHandler[];
  handler: (req: Request, res: Response) => void | Promise<void>;
}

/** Runs an async handler body, passing a thrown error or rejection to `next`. */
function forwardErrors(
  body: (req: Request, res: Response) => Promise<boolean>,
): RequestHandler {
  return (req, res, next) => {
    body(req, res).then(
      (proceed) => {
        if (proceed) next();
      },
      (err: unknown) => next(err),
    );
  };
}

function buildAuthnHandler(authn: AuthnService[] = []): RequestHandler | undefined {
  if (authn.length === 0) return undefined;
  return forwardErrors(async (req, res) => {
    for (const service of authn) {
      const result = await service.identify(req);
      if (result.identified) {
        res.locals.user = result.user;
        return true;
      }
    }
    res.status(401).json({ error: "unauthorized" });
    return false;
  });
}

function buildAuthzHandler(authz: AuthzService[] = []): RequestHandler | undefined {
  if (authz.length === 0) return undefined;
  return forwardErrors(async (req, res) => {
    for (const service of authz) {
      if ((await service.authorize(req, res.locals.user)) !== "allow") {
        res.status(403).json({ error: "forbidden" });
        return false;
      }
    }
    return true;
  });
}

/**
 * Build the body-parser `RequestHandler` for a route's `bodyParser` kind. All
 * variants share a `verify` callback that stashes the exact wire bytes on
 * `req.rawBody`, so `RawBody` params work whether or not the route also
 * parses `req.body` via `Body<S>`/`FormBody<S>`/the two-arg `Body<S, C>` form.
 */
function bodyParserMiddleware(kind: NonNullable<RouteDefinition["bodyParser"]>): RequestHandler {
  const verify = (req: Request, _res: Response, buf: Buffer): void => {
    req.rawBody = buf;
  };
  if (typeof kind === "object") {
    const { contentType, decode } = kind;
    const rawParser = express.raw({ type: contentType, verify });
    return (req, res, next) => {
      rawParser(req, res, (err: unknown) => {
        if (err) {
          next(err);
          return;
        }
        // Content-Type didn't match `contentType` — express.raw() left
        // req.body untouched (no other parser ran), so there's nothing to
        // decode; the route's S.safeParse(req.body) will reject it as
        // expected.
        if (!Buffer.isBuffer(req.body)) {
          next();
          return;
        }
        try {
          req.body = decode(req.body);
        } catch (decodeError) {
          next(decodeError);
          return;
        }
        next();
      });
    };
  }
  switch (kind) {
    case "json":
      return express.json({ verify });
    case "urlencoded":
      return express.urlencoded({ extended: true, verify });
    case "raw":
      return express.raw({ type: "*/*", verify });
  }
}

/** Request-lifecycle hooks that apply to every route registered via `bellowsRoutes`. */
export interface BellowsHooks {
  /** Runs before any route's middleware/handler, for every request. */
  onRequest?: RequestHandler;
  /** Runs after the response has been sent, for every request. */
  onResponse?: (req: Request, res: Response) => void;
  /**
   * Global middleware injected into every route's chain after authn and
   * before authz, so it can read the identified `res.locals.user` and
   * `authorize()` runs inside whatever it sets up. Routes declaring no
   * `authn` run it too, with `res.locals.user` unset. Unlike `onRequest` this
   * can't be a `router.use`: router-level middleware runs ahead of every
   * route's authn.
   */
  postAuthn?: RequestHandler | RequestHandler[];
  /**
   * Error-handling middleware registered after all routes, so an `HttpError`
   * thrown (or passed to `next`) by any route's `identify()`, `authorize()`,
   * middleware, or handler is converted to a response — Express 5 forwards rejected
   * promises from async handlers automatically. Defaults to `errorHandler`
   * from `./errors.js`, which only ever intercepts its own `HttpError` —
   * anything else it forwards via `next(err)` rather than responding, so it
   * composes safely with a consumer's own app-level handler mounted after
   * `bellowsRoutes()` (e.g. for a separate `HttpError`-like hierarchy) even
   * without opting out. Pass `false` to disable it entirely, e.g. when a
   * shared instance is mounted once on the parent app instead of per-router.
   */
  errorHandler?: ErrorRequestHandler | false;
}

/** Returns an Express Router with all routes from `routes` registered on it. */
export function bellowsRoutes(routes: Iterable<RouteDefinition>, hooks: BellowsHooks = {}): Router {
  const router = Router();

  if (hooks.onRequest) {
    router.use(hooks.onRequest);
  }
  if (hooks.onResponse) {
    const onResponse = hooks.onResponse;
    router.use((req, res, next) => {
      res.on("finish", () => onResponse(req, res));
      next();
    });
  }

  const postAuthn = hooks.postAuthn
    ? Array.isArray(hooks.postAuthn)
      ? hooks.postAuthn
      : [hooks.postAuthn]
    : [];

  for (const route of routes) {
    const authnHandler = buildAuthnHandler(route.authn);
    const authzHandler = buildAuthzHandler(route.authz);
    const handlers: RequestHandler[] = [
      ...(route.bodyParser ? [bodyParserMiddleware(route.bodyParser)] : []),
      ...(authnHandler ? [authnHandler] : []),
      ...postAuthn,
      ...(authzHandler ? [authzHandler] : []),
      ...(route.middleware ?? []),
      route.handler,
    ];
    switch (route.method) {
      case "GET":    router.get(route.path, ...handlers);    break;
      case "POST":   router.post(route.path, ...handlers);   break;
      case "PUT":    router.put(route.path, ...handlers);    break;
      case "DELETE": router.delete(route.path, ...handlers); break;
      case "PATCH":  router.patch(route.path, ...handlers);  break;
    }
  }

  if (hooks.errorHandler !== false) {
    router.use(hooks.errorHandler ?? errorHandler);
  }

  return router;
}
