import { readFileSync, statSync } from "node:fs";
import { parseSync } from "oxc-parser";
import { ResolverFactory } from "oxc-resolver";

/**
 * Finds `bellowsCompose` composites (ADR-0008) so the decorator strip can
 * delete `@AdminRoute` the way it deletes `@Middleware(...)`: a composite is
 * `bellowsCompose`'s no-op return value.
 *
 * Recognition matches `anvil-bellows`: a top-level `const` initialized by a
 * `bellowsCompose(...)` imported from `@anvil-di/bellows`, or a `const` typed
 * `BellowsComposite` (how one looks through a `.d.ts`). Imports resolve with
 * the same `oxc-resolver` options `anvil-bellows` uses, following `export {…}
 * from` and `export * from` re-exports.
 */

const BELLOWS = "@anvil-di/bellows";
const MAX_DEPTH = 32;

export interface EstreeNode {
  type?: string;
  [key: string]: unknown;
}

interface FileIndex {
  composites: Set<string>;
  /** Local name → the import it binds. */
  imports: Map<string, { spec: string; imported: string }>;
  /** Exported name → a local name, or a re-export from another module. */
  exports: Map<string, { local: string } | { spec: string; imported: string }>;
  starExports: string[];
}

function name(node: unknown): string | undefined {
  const n = node as EstreeNode | undefined;
  if (n?.type === "Identifier") return n["name"] as string;
  if (n?.type === "Literal" && typeof n["value"] === "string") return n["value"];
  return undefined;
}

function lang(file: string): "js" | "jsx" | "ts" | "tsx" | "dts" {
  if (/\.d\.[cm]?ts$/.test(file)) return "dts";
  if (file.endsWith(".tsx")) return "tsx";
  if (file.endsWith(".jsx")) return "jsx";
  if (/\.[cm]?js$/.test(file)) return "js";
  return "ts";
}

/** Local names that call `bellowsCompose`: named imports, and namespaces for `ns.bellowsCompose`. */
function composeBindings(program: EstreeNode): { named: Set<string>; namespaces: Set<string> } {
  const named = new Set<string>();
  const namespaces = new Set<string>();
  for (const node of (program["body"] as EstreeNode[] | undefined) ?? []) {
    if (node.type !== "ImportDeclaration" || node["importKind"] === "type") continue;
    if ((node["source"] as { value?: string } | undefined)?.value !== BELLOWS) continue;
    for (const spec of (node["specifiers"] as EstreeNode[] | undefined) ?? []) {
      if (spec["importKind"] === "type") continue;
      const local = name(spec["local"]);
      if (local === undefined) continue;
      if (spec.type === "ImportNamespaceSpecifier") namespaces.add(local);
      else if (spec.type === "ImportSpecifier" && name(spec["imported"]) === "bellowsCompose") named.add(local);
    }
  }
  return { named, namespaces };
}

function isComposeCall(init: EstreeNode | undefined, bindings: ReturnType<typeof composeBindings>): boolean {
  if (init?.type !== "CallExpression") return false;
  const callee = init["callee"] as EstreeNode;
  if (callee.type === "Identifier") return bindings.named.has(callee["name"] as string);
  if (callee.type === "MemberExpression" && callee["computed"] !== true) {
    return bindings.namespaces.has(name(callee["object"]) ?? "") && name(callee["property"]) === "bellowsCompose";
  }
  return false;
}

function isCompositeType(id: EstreeNode): boolean {
  const annotation = (id["typeAnnotation"] as EstreeNode | undefined)?.["typeAnnotation"] as EstreeNode | undefined;
  if (annotation?.type === "TSTypeReference") {
    const typeName = annotation["typeName"] as EstreeNode;
    const last = typeName.type === "TSQualifiedName" ? typeName["right"] : typeName;
    return name(last) === "BellowsComposite";
  }
  if (annotation?.type === "TSImportType") {
    return name(annotation["qualifier"]) === "BellowsComposite";
  }
  return false;
}

/** Top-level composite consts in `program`, exported or not. */
export function localComposites(program: EstreeNode): Set<string> {
  const bindings = composeBindings(program);
  const found = new Set<string>();
  for (let node of (program["body"] as EstreeNode[] | undefined) ?? []) {
    if (node.type === "ExportNamedDeclaration" && node["declaration"]) node = node["declaration"] as EstreeNode;
    if (node.type !== "VariableDeclaration" || node["kind"] !== "const") continue;
    for (const decl of (node["declarations"] as EstreeNode[] | undefined) ?? []) {
      const id = decl["id"] as EstreeNode;
      if (id.type !== "Identifier") continue;
      if (isComposeCall(decl["init"] as EstreeNode | undefined, bindings) || isCompositeType(id)) {
        found.add(id["name"] as string);
      }
    }
  }
  return found;
}

function indexProgram(program: EstreeNode): FileIndex {
  const index: FileIndex = {
    composites: localComposites(program),
    imports: new Map(),
    exports: new Map(),
    starExports: [],
  };
  for (const node of (program["body"] as EstreeNode[] | undefined) ?? []) {
    const spec = (node["source"] as { value?: string } | undefined)?.value;
    if (node.type === "ImportDeclaration" && spec !== undefined && node["importKind"] !== "type") {
      for (const s of (node["specifiers"] as EstreeNode[] | undefined) ?? []) {
        const local = name(s["local"]);
        if (s.type === "ImportSpecifier" && s["importKind"] !== "type" && local !== undefined) {
          index.imports.set(local, { spec, imported: name(s["imported"]) ?? local });
        }
      }
    } else if (node.type === "ExportAllDeclaration" && spec !== undefined && node["exported"] == null) {
      index.starExports.push(spec);
    } else if (node.type === "ExportNamedDeclaration") {
      const declaration = node["declaration"] as EstreeNode | undefined;
      if (declaration?.type === "VariableDeclaration") {
        for (const decl of (declaration["declarations"] as EstreeNode[] | undefined) ?? []) {
          const local = name(decl["id"]);
          if (local !== undefined) index.exports.set(local, { local });
        }
      }
      for (const s of (node["specifiers"] as EstreeNode[] | undefined) ?? []) {
        const local = name(s["local"]);
        const exported = name(s["exported"]) ?? local;
        if (local === undefined || exported === undefined) continue;
        index.exports.set(exported, spec === undefined ? { local } : { spec, imported: local });
      }
    }
  }
  return index;
}

export class CompositeIndex {
  private readonly resolver = new ResolverFactory({
    extensions: [".ts", ".tsx", ".d.ts", ".js", ".jsx"],
    extensionAlias: { ".js": [".ts", ".d.ts", ".js"] },
    conditionNames: ["types", "import", "node"],
    mainFields: ["types", "typings", "module", "main"],
    tsconfig: "auto",
  });
  private readonly files = new Map<string, { mtimeMs: number; index: FileIndex | null }>();

  /** Whether `imported`, as exported by the module `spec` resolves to from `importer`, is a composite. */
  isImportedComposite(importer: string, spec: string, imported: string): boolean {
    return this.isExport(importer, spec, imported, new Set(), 0);
  }

  private isExport(importer: string, spec: string, exported: string, seen: Set<string>, depth: number): boolean {
    if (depth > MAX_DEPTH || spec === BELLOWS) return false;
    const file = this.resolve(importer, spec);
    if (file === undefined) return false;
    const key = `${file}\0${exported}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const index = this.index(file);
    if (index === null) return false;
    const target = index.exports.get(exported);
    if (target !== undefined) {
      if ("spec" in target) return this.isExport(file, target.spec, target.imported, seen, depth + 1);
      if (index.composites.has(target.local)) return true;
      const viaImport = index.imports.get(target.local);
      return viaImport !== undefined && this.isExport(file, viaImport.spec, viaImport.imported, seen, depth + 1);
    }
    return index.starExports.some((star) => this.isExport(file, star, exported, seen, depth + 1));
  }

  private resolve(importer: string, spec: string): string | undefined {
    return this.resolver.resolveFileSync(importer, spec).path;
  }

  private index(file: string): FileIndex | null {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      return null;
    }
    const cached = this.files.get(file);
    if (cached?.mtimeMs === mtimeMs) return cached.index;
    const parsed = parseSync(file, readFileSync(file, "utf8"), { lang: lang(file) });
    const index = parsed.errors.length > 0 ? null : indexProgram(parsed.program as unknown as EstreeNode);
    this.files.set(file, { mtimeMs, index });
    return index;
  }
}
