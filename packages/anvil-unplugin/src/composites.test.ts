import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stripNoopDecorators } from "./decorator-strip.js";

const roots: string[] = [];

function project(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "anvil-composites-")));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const POLICIES = `import { Authn, Tag, bellowsCompose } from "@anvil-di/bellows";
import { SessionAuthn } from "./auth";
export const AdminRoute = bellowsCompose(Authn(SessionAuthn), Tag("admin"));
`;

function stripIn(root: string, rel: string, code: string): ReturnType<typeof stripNoopDecorators> {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, code);
  return stripNoopDecorators(code, file);
}

const controller = (decorator: string, from: string): string => `import { Controller, Get } from "@anvil-di/bellows";
import { ${decorator} } from "${from}";
@Controller("/admin")
@${decorator.split(" as ").pop()!}
export class AdminController {
  @Get("/") list(): void {}
}
`;

describe("stripNoopDecorators: bellowsCompose composites", () => {
  it("removes a composite declared in the same file, applied bare", () => {
    const root = project({});
    const result = stripIn(
      root,
      "src/c.ts",
      `import { Controller, Middleware, bellowsCompose } from "@anvil-di/bellows";
const Audited = bellowsCompose(Middleware(audit));
@Controller("/x")
@Audited
export class X {}
`,
    );
    expect(result?.removed).toBe(2);
    expect(result?.code).not.toContain("@Audited");
    expect(result?.code).toContain("const Audited = bellowsCompose(Middleware(audit));");
  });

  it("removes an aliased composite imported from a relative module", () => {
    const root = project({ "src/policies.ts": POLICIES });
    const result = stripIn(root, "src/admin.controller.ts", controller("AdminRoute as Admin", "./policies"));
    expect(result?.removed).toBe(3);
    expect(result?.code).not.toContain("@Admin");
  });

  it("follows `export *` and renamed `export { … } from` barrels", () => {
    const root = project({
      "src/policies/admin.ts": POLICIES.replace("./auth", "../auth"),
      "src/policies/audit.ts": `import { Middleware, bellowsCompose } from "@anvil-di/bellows";
export const Audited = bellowsCompose(Middleware(audit));
`,
      "src/policies/index.ts": `export * from "./admin";
export { Audited as Logged } from "./audit";
`,
    });
    expect(stripIn(root, "src/a.controller.ts", controller("AdminRoute", "./policies/index.js"))?.removed).toBe(3);
    expect(stripIn(root, "src/b.controller.ts", controller("Logged", "./policies"))?.removed).toBe(3);
  });

  it("follows a composite imported into a module and re-exported from it", () => {
    const root = project({
      "src/policies.ts": POLICIES,
      "src/public-api.ts": `import { AdminRoute } from "./policies";
export { AdminRoute };
`,
    });
    expect(stripIn(root, "src/c.controller.ts", controller("AdminRoute", "./public-api"))?.removed).toBe(3);
  });

  it("resolves tsconfig paths", () => {
    const root = project({
      "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@policies/*": ["src/policies/*"] } } }),
      "src/policies/admin.ts": POLICIES.replace("./auth", "../auth"),
    });
    expect(stripIn(root, "src/c.controller.ts", controller("AdminRoute", "@policies/admin"))?.removed).toBe(3);
  });

  it("recognizes a package composite through its declaration file", () => {
    const root = project({
      "node_modules/@acme/policies/package.json": JSON.stringify({
        name: "@acme/policies",
        types: "./index.d.ts",
        main: "./index.js",
      }),
      "node_modules/@acme/policies/index.d.ts": `import type { BellowsComposite } from "@anvil-di/bellows";
export declare const Shared: BellowsComposite;
`,
      "node_modules/@acme/policies/index.js": "export const Shared = () => {};\n",
    });
    expect(stripIn(root, "src/c.controller.ts", controller("Shared", "@acme/policies"))?.removed).toBe(3);
  });

  it("leaves imported decorators that aren't composites", () => {
    const root = project({
      "src/real.ts": `export function Logged(target: unknown): void {}
export const Cached = makeCache();
`,
    });
    const logged = stripIn(root, "src/a.controller.ts", controller("Logged", "./real"));
    expect(logged?.removed).toBe(2);
    expect(logged?.code).toContain("@Logged");
    expect(stripIn(root, "src/b.controller.ts", controller("Cached", "./real"))?.code).toContain("@Cached");
    expect(stripIn(root, "src/c.controller.ts", controller("Missing", "./does-not-exist"))?.code).toContain("@Missing");
  });

  it("leaves a composite applied in call form", () => {
    const root = project({ "src/policies.ts": POLICIES });
    const result = stripIn(
      root,
      "src/c.controller.ts",
      `import { Controller } from "@anvil-di/bellows";
import { AdminRoute } from "./policies";
@Controller("/x")
@AdminRoute()
export class X {}
`,
    );
    expect(result?.code).toContain("@AdminRoute()");
  });

  it("re-reads a definition file that changed", () => {
    const root = project({ "src/policies.ts": POLICIES });
    const code = controller("AdminRoute", "./policies");
    expect(stripIn(root, "src/c.controller.ts", code)?.code).not.toContain("@AdminRoute");

    const policies = path.join(root, "src/policies.ts");
    writeFileSync(policies, "export function AdminRoute(target: unknown): void {}\n");
    const later = new Date(Date.now() + 5_000);
    utimesSync(policies, later, later);
    expect(stripIn(root, "src/c.controller.ts", code)?.code).toContain("@AdminRoute");
  });

  it("terminates on an `export *` cycle", () => {
    const root = project({
      "src/a.ts": 'export * from "./b";\n',
      "src/b.ts": 'export * from "./a";\n',
    });
    expect(stripIn(root, "src/c.controller.ts", controller("AdminRoute", "./a"))?.code).toContain("@AdminRoute");
  });
});
