import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';

/**
 * Collect a declaration's modifier keywords. In VB the modifiers are wrapped in
 * a `modifiers` node (`field('modifiers', optional($.modifiers))`) whose children
 * are `modifier` tokens — unlike C#, where each modifier is a direct child. So we
 * descend one level. Returns the raw keyword texts (`Public`, `Shared`, `Async`…).
 */
function vbModifiers(node: SyntaxNode): string[] {
  const mods =
    node.childForFieldName('modifiers') ??
    node.namedChildren.find((c: SyntaxNode) => c.type === 'modifiers');
  if (!mods) return [];
  const out: string[] = [];
  for (let i = 0; i < mods.namedChildCount; i++) {
    const m = mods.namedChild(i);
    if (m?.type === 'modifier') out.push(m.text);
  }
  return out;
}

// VB built-in scalar types — never a user symbol, so a `With`/inheritance/return
// reference to one must not name-match a same-named user method (`Object.DoThing`).
const VB_PRIMITIVE_TYPES = new Set([
  'Boolean', 'Byte', 'Short', 'Integer', 'Long', 'Single', 'Double', 'Decimal',
  'Char', 'String', 'Object', 'Date',
]);

// Node types that bound a name-resolution scope (a declaration of a variable in a
// nested type isn't visible to an outer one). Module-level so it isn't rebuilt per
// inferDeclaredType call.
const VB_SCOPE_TYPES = new Set([
  'method_declaration', 'constructor_declaration', 'property_declaration',
  'class_block', 'module_block', 'structure_block',
]);

/**
 * Normalize a VB type's source text to the bare name it resolves against: drop
 * generic args `(Of …)` and a trailing array rank, reduce a dotted namespace to its
 * last segment (`FamilyWare.Foo.TableDocument` → `TableDocument`, `IRepository(Of
 * Account)` → `IRepository`). Returns undefined for a primitive or non-identifier.
 */
function bareTypeName(text: string): string | undefined {
  const last = text
    .trim()
    .replace(/\(\s*Of\b[\s\S]*$/i, '') // generic args `(Of …)`
    .replace(/\(\s*[,\s]*\)\s*$/, '') // array rank `()` / `(,)`
    .split('.')
    .pop()
    ?.trim();
  if (!last || !/^[A-Za-z_]\w*$/.test(last) || VB_PRIMITIVE_TYPES.has(last)) return undefined;
  return last;
}

/** The bare name of a `type` node — used for `Inherits`/`Implements` operands. */
function vbBaseTypeName(typeNode: SyntaxNode, source: string): string | undefined {
  if (typeNode.type === 'primitive_type') return undefined;
  return bareTypeName(getNodeText(typeNode, source));
}

/** A method/function's declared return type (the `return_type` field), bare name. */
function extractVbReturnType(node: SyntaxNode, source: string): string | undefined {
  const typeNode = node.childForFieldName('return_type');
  if (!typeNode || typeNode.type === 'primitive_type' || typeNode.type === 'array_type') return undefined;
  return bareTypeName(getNodeText(typeNode, source));
}

/** The bare type name a `New <Type>(…)` expression constructs. */
function newExpressionType(node: SyntaxNode, source: string): string | undefined {
  const typeNode = node.namedChildren.find(
    (c: SyntaxNode) => c.type === 'namespace_name' || c.type === 'identifier' || c.type === 'generic_type'
  );
  return typeNode ? bareTypeName(getNodeText(typeNode, source)) : undefined;
}

/** The bare type named by an `As <Type>` / `As New <Type>` clause hanging off `node`. */
function asClauseType(node: SyntaxNode, source: string): string | undefined {
  const as = node.namedChildren.find((c: SyntaxNode) => c.type === 'as_clause');
  if (!as) return undefined;
  const typeNode = as.childForFieldName('type');
  if (typeNode) return vbBaseTypeName(typeNode, source);
  const newNode = as.childForFieldName('new') ?? as.namedChildren.find((c) => c.type === 'new_expression');
  return newNode ? newExpressionType(newNode, source) : undefined;
}

/**
 * Best-effort declared type of a simple variable/field/parameter `varName` visible
 * from `fromNode`, by walking outward through the enclosing method then type and
 * scanning each scope for its declaration. Returns the bare type name, or undefined
 * when it can't be determined (a framework type, a complex target, no `As` clause) —
 * in which case the caller emits NO call edge rather than an unresolvable bare one.
 */
function inferDeclaredType(fromNode: SyntaxNode, varName: string, source: string): string | undefined {
  for (let scope: SyntaxNode | null = fromNode.parent; scope; scope = scope.parent) {
    if (!VB_SCOPE_TYPES.has(scope.type)) continue;
    const stack: SyntaxNode[] = [scope];
    while (stack.length) {
      const n = stack.pop()!;
      // Parameters and field `variable_declarator`s carry name + as_clause as children.
      if (n.type === 'parameter' || n.type === 'variable_declarator') {
        const nm = n.childForFieldName('name');
        if (nm && getNodeText(nm, source) === varName) {
          const t = asClauseType(n, source);
          if (t) return t;
        }
      }
      // `Dim x As T` pairs an inline `name` field with the next `as_clause` sibling.
      if (n.type === 'dim_statement') {
        let matched = false;
        for (let i = 0; i < n.namedChildCount; i++) {
          const c = n.namedChild(i);
          if (!c) continue;
          if (c.type === 'identifier') matched = getNodeText(c, source) === varName;
          else if (c.type === 'as_clause' && matched) {
            const tn = c.childForFieldName('type');
            const t = tn ? vbBaseTypeName(tn, source) : undefined;
            if (t) return t;
            matched = false;
          }
        }
      }
      // Don't descend into nested types — a same-named member there isn't this scope's.
      for (let i = 0; i < n.namedChildCount; i++) {
        const c = n.namedChild(i);
        if (c && c !== scope && !VB_SCOPE_TYPES.has(c.type)) stack.push(c);
      }
    }
  }
  return undefined;
}

/**
 * Receiver type for a leading-dot call (`.Member(…)`) — inferred from the nearest
 * enclosing `With <target>` block: `With New Foo()` → `Foo`; `With someVar` → the
 * declared type of `someVar`. Returns undefined when it can't be resolved.
 */
function withReceiverType(callNode: SyntaxNode, source: string): string | undefined {
  let w: SyntaxNode | null = callNode.parent;
  while (w && w.type !== 'with_statement') w = w.parent;
  if (!w) return undefined;
  let target = w.childForFieldName('target');
  if (target && target.type === 'expression') target = target.namedChild(0);
  if (!target) return undefined;
  if (target.type === 'new_expression') return newExpressionType(target, source);
  if (target.type === 'identifier') return inferDeclaredType(callNode, getNodeText(target, source), source);
  return undefined;
}

export const vbnetExtractor: LanguageExtractor = {
  functionTypes: [],
  // A VB `Module` is a static container of procedures — treated as a class so its
  // members get `contains` edges and qualified names, like a C# static class.
  classTypes: ['class_block', 'module_block'],
  methodTypes: ['method_declaration', 'constructor_declaration'],
  interfaceTypes: ['interface_block'],
  structTypes: ['structure_block'],
  enumTypes: ['enum_block'],
  enumMemberTypes: ['enum_member'],
  // Delegates are named function types — closest to a type alias.
  typeAliasTypes: ['delegate_declaration'],
  // Namespaces qualify type names so same-named types in different namespaces stay
  // distinguishable. `extractFilePackage` pushes the namespace onto the scope.
  packageTypes: ['namespace_block'],
  importTypes: ['imports_statement'],
  callTypes: ['invocation'],
  variableTypes: ['dim_statement'],
  // `field_declaration` = class/module fields; `const_declaration` = constants
  // (marked via isConst so value-reference edges target them).
  fieldTypes: ['field_declaration', 'const_declaration'],
  propertyTypes: ['property_declaration'],

  nameField: 'name',
  // VB declarations have NO `body` field — statements are inline children between
  // the header and `End Sub`/`End Function`. resolveBody points body resolution at
  // the node itself so call/reference extraction visits those statements; without
  // it, the core only visits a resolved body and every in-method call is lost.
  bodyField: 'body',
  paramsField: 'parameters',
  returnField: 'return_type',
  resolveBody: (node) => node,

  // VB writes `Inherits`/`Implements` as their own line-terminated statements
  // inside the type body (parsed as members), so the core's field-based
  // inheritance extractor never sees them. Emit the extends/implements references
  // here, against the enclosing type on the scope stack, so the graph gets a real
  // inheritance hierarchy (e.g. EStatementCSVYuki → EStatementCSV → EStatement).
  visitNode: (node, ctx) => {
    // Inherits/Implements → extends/implements edges (the clauses are line-statements
    // the core's field-based inheritance extractor can't see).
    if (node.type === 'inherits_clause' || node.type === 'implements_clause') {
      const typeId = ctx.nodeStack[ctx.nodeStack.length - 1];
      if (!typeId) return true; // nothing to attach to — still consumed
      const referenceKind = node.type === 'inherits_clause' ? 'extends' : 'implements';
      for (const operand of node.namedChildren) {
        if (operand.type !== 'type') continue;
        const name = vbBaseTypeName(operand, ctx.source);
        if (!name) continue;
        ctx.addUnresolvedReference({
          fromNodeId: typeId,
          referenceName: name,
          referenceKind,
          line: operand.startPosition.row + 1,
          column: operand.startPosition.column,
        });
      }
      return true; // handled — don't descend
    }

    return false;
  },

  // With-receiver inference for leading-dot calls (`With obj` … `.Member(…)`): the
  // receiver is implicit, so the core would otherwise record the bare `.Member`
  // (unresolvable, or a false name-match). Calls are extracted by the body walker,
  // not visitNode, so this runs from extractCall's resolveCallName hook. Qualify the
  // member with the inferred With-target type; drop it when the type is unknown
  // (a framework target, a complex expression) — a bare ref is worse than none, the
  // failure mode that regressed a naive leading-dot attempt.
  resolveCallName: (node, source) => {
    if (node.type !== 'invocation') return undefined;
    const target = node.childForFieldName('target');
    if (target?.type !== 'implicit_member_access') return undefined;
    const member = target.childForFieldName('member');
    if (!member) return { skip: true };
    const receiver = withReceiverType(node, source);
    if (!receiver) return { skip: true };
    return { name: `${receiver}.${getNodeText(member, source)}` };
  },

  // `Sub New(...)` constructors have no `name` field — give them a stable name.
  resolveName: (node) => (node.type === 'constructor_declaration' ? 'New' : undefined),

  getReturnType: extractVbReturnType,

  extractPackage: (node: SyntaxNode, source: string) => {
    const name = node.childForFieldName('name');
    return name ? getNodeText(name, source) : null;
  },

  extractImport: (node: SyntaxNode, source: string) => {
    const importText = source.substring(node.startIndex, node.endIndex).trim();
    // `Imports System.Collections.Generic` (one namespace_name per `namespace`
    // field; a multi-namespace line keeps only the first — rare in practice).
    const ns = node.namedChildren.find((c: SyntaxNode) => c.type === 'namespace_name');
    if (!ns) return null;
    return { moduleName: getNodeText(ns, source), signature: importText };
  },

  getVisibility: (node) => {
    const mods = vbModifiers(node);
    if (mods.includes('Public')) return 'public';
    if (mods.includes('Private')) return 'private';
    if (mods.includes('Protected')) return 'protected';
    if (mods.includes('Friend')) return 'internal'; // VB `Friend` ≡ C# `internal`
    return undefined;
  },

  // `Shared` (and module-level `Static`) members are type-level, like C# `static`.
  isStatic: (node) => vbModifiers(node).some((m) => m === 'Shared' || m === 'Static'),
  isAsync: (node) => vbModifiers(node).includes('Async'),
  // A `Const` field is its own node type in the grammar.
  isConst: (node) => node.type === 'const_declaration',
};
