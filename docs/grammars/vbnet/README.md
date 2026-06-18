# Vendored VB.NET grammar

`src/extraction/wasm/tree-sitter-vb-dotnet.wasm` is built from
[`CodeAnt-AI/tree-sitter-vb-dotnet`](https://github.com/CodeAnt-AI/tree-sitter-vb-dotnet)
(MIT) with the local patches recorded here. There is no VB.NET grammar in
`tree-sitter-wasms`, and the upstream 0.1.x grammar can't parse several
constructs that are pervasive in real VB.NET — so we vendor a patched build,
the same pattern used for the C#/Lua grammars.

## Why patched

Upstream (v0.1.9) produced `ERROR` trees on ordinary VB. Each patch closes a
construct that would otherwise corrupt the parse (and silently drop adjacent
symbols, since tree-sitter error recovery can swallow the following member):

| Construct | Upstream behaviour | Patch |
|---|---|---|
| Generic decls `(Of T)` / args `List(Of String)` | `(` … `)` unparsed → ERROR | wrap `type_parameters` / `type_argument_list` in `'(' … ')'` |
| Separate-line `Inherits` / `Implements` | only accepted inline on the `Class` line (which is invalid VB) | make the clauses `_terminator`-terminated and parse them as member declarations |
| Member-level `Implements IFace.Member` / `Handles obj.Event` | ERROR, dropped the following member | add `member_implements_clause` / `handles_clause` to `method_declaration` (+ `Implements` on `property_declaration`) |
| `New Foo("x")` | `(...)` mis-read as an array rank → ERROR | `new_expression` parses only the type name (+ `(Of …)`), letting `argument_list` claim the parens; drop the redundant trailing array-rank from the plain `type` branch; add the `argument_list`/`array_rank_specifier` GLR conflict |
| `Dim x As New Foo(args)` ("As New" shorthand) | MISSING terminator → ERROR | `as_clause` accepts `As New <new_expression>` |
| Nested types (`Enum`/`Class`/`Structure`/`Interface` inside a type) | not a valid member → ERROR | add the type blocks to `_member_declaration` |
| `#Region` / `#End Region` / `#If` between members | not a valid member → ERROR | add `preprocessor_directive` to members, namespaces and the file body |
| Blank lines between `Imports` groups | `repeat(imports_statement)` had no room → ERROR | fold imports into the top-level repeat alongside `blank_line` |
| `Enum X As Integer` (underlying type) | no `As` clause on enum → ERROR | `optional(As <type>)` on `enum_block` |
| `For Each row As T In coll` (typed loop var) | no `As` on the loop variable → ERROR | `optional(as_clause)` on `for_each_statement` |
| `Dim params() As Object = …` (array declarator) | `dim_statement` had no rank → ERROR, cascaded into the next statement | `optional(array_rank \| (size))` on the Dim variable |
| `<Serializable()> _` / inline `<Foo> Sub` (attribute) | `attribute_block` forced a trailing terminator → ERROR | make that terminator optional |
| Null-conditional `obj?.Member` | `?.` unparsed → ERROR | `member_access` accepts `.` or `?.` |
| Implicit line continuation (multi-line param/arg lists, `… &`-continued expressions) | newline ended the statement mid-construct → ERROR | newline-tolerant `parameter_list`/`argument_list`/`array_literal`/parenthesized-expr, and a newline allowed after a binary operator (see "Implicit line continuation" below) |
| Leading-dot `With`-member access (`With obj` … `.Member`) | `.Member` (no receiver) unparsed → ERROR that dropped the whole `With` body | `implicit_member_access` rule; the extractor then infers the receiver (footnote ³ below) |

`grammar.patch` is the full unified diff vs the upstream `grammar.js`;
`grammar.js` here is the patched source.

## Rebuild the wasm

Needs the tree-sitter CLI and emscripten (or Docker).

```bash
git clone https://github.com/CodeAnt-AI/tree-sitter-vb-dotnet
cd tree-sitter-vb-dotnet && npm install
git apply /path/to/docs/grammars/vbnet/grammar.patch    # or copy grammar.js over
npx tree-sitter generate
npx tree-sitter build --wasm .
cp tree-sitter-vb_dotnet.wasm \
   /path/to/codegraph/src/extraction/wasm/tree-sitter-vb-dotnet.wasm
```

Then `npm run build` (copy-assets ships the wasm into `dist/`) and health-check:

```bash
node scripts/add-lang/check-grammar.mjs \
  src/extraction/wasm/tree-sitter-vb-dotnet.wasm a-valid-sample.vb
```

## Real-world status (validated on a 1,146-file VB.NET codebase)

The patches above were driven by a root-cause analysis of a real 1,146-file
VB.NET codebase (first-error and smallest-span error per file, to see causes
before the cascade). They raised the clean-parse rate **22% → ~34%**, and —
because tree-sitter error recovery is local, so shrinking each error region
exposes more parseable code — lifted extraction far more than the clean-rate
alone suggests:

| | @22% grammar | current |
|---|---|---|
| methods | 11,513 | 12,983³ |
| types (class/struct/interface) | 1,913 | 2,083 |
| call edges | 42,002 | **53,254**¹ |
| cross-file call edges | 30,495 | **40,390**¹ |
| extends / implements edges | 14 total | **555 / 36**² |

No node explosion; index of all 1,146 files in ~14s.

¹ The big jump in call edges came from handling **implicit line continuation**
(below). Edge totals are also *after* two precision filters that trade raw count
for correctness: the VB-intrinsics resolver filter (removed ~2,300 `UBound`→field
/ `Left`→enum-member false edges, `src/resolution/index.ts` `VB_BUILT_INS`) and
`With`-receiver inference (³ below). Both lower the count while raising precision.

² `Inherits`/`Implements` emit real `extends`/`implements` edges via a visitNode
hook in `languages/vbnet.ts` (the clauses are line-statements the core's
field-based inheritance extractor can't see).

³ **`With`-receiver inference.** A leading-dot call inside `With <target>` has an
implicit receiver, so the core would record the bare member name `Member` — which
name-matches *any* same-named method (a wrong-receiver edge). The vbnet extractor
infers the target's type (`With New Foo()` → `Foo`; `With someVar` → its declared
type) and qualifies the call to `Type.Member`, or drops it when the type can't be
inferred (a framework target, `Object`/untyped) — a bare ref is worse than none.
This parsed **+264 more methods** (the `With` blocks themselves now extract) and
the call count fell 53,804 → 53,254: it removes imprecise bare matches faster than
it adds precise qualified ones (most `With` targets are framework types → dropped),
the same precision-over-count profile as the intrinsics filter. Implemented via a
general `resolveCallName` extractor hook (`languages/vbnet.ts` `resolveCallName` +
`withReceiverType`).

### Implicit line continuation — targeted, not a global scanner

VB lets a statement span lines without the `_` character (after `(`/`,`, after a
trailing binary operator, before `.`), and that was the single largest error
bucket. Two approaches were benchmarked:

- **Global external scanner** (`valid_symbols`-driven: emit `_newline` only where
  a terminator is valid, swallow it as whitespace elsewhere). Elegant, but it
  **regressed extraction** — call edges 50,759 → 47,916 — because on error-heavy
  code (~65% of files have some error) it joins lines across *broken* statements,
  enlarging each error region. Reverted.
- **Targeted grammar-level tolerance** (shipped): the grammar accepts newlines in
  exactly the continuation positions — after `(` and `,` and before `)` in
  `parameter_list`/`argument_list`, inside `array_literal`/parenthesized
  expressions, and after a binary operator in `binary_expression`. Newlines stay
  significant everywhere else, so a broken statement is **never** merged with the
  next. This *raised* call edges to **53,804 (+11%)** with no regression, recovering
  the interiors of multi-line statements (param lists, the `… & _`-free multi-line
  SQL idiom) that previously errored and dropped their call sites.

The lesson: on error-heavy code, optimize for **call edges, not clean-parse %**,
and prefer narrowly-scoped grammar rules over a global newline scanner.

### Continuation tail — attempted, rejected on evidence

The *bounded* continuation positions above (inside `()`/`{}`, after a binary
operator) are safe because the parser can only join a single bounded follow-on.
The remaining continuation shapes are **not** bounded, and benchmarking confirmed
they hurt:

- **Newline after `.`** (`a.`⏎`B()` chains) and **newline after `=`** (`x =`⏎`v`):
  almost every next line starts with an identifier/expression, so on broken code
  these greedily join the following line and *expand* error regions — call edges
  fell 53,804 → 51,421.
- **Leading-dot `With`-member access**, *naive* version (parse `.Member`, let the
  core record the bare name): raised methods but dropped call edges (→ 52,051) —
  the receiver-less `.Member` name-matches the wrong methods. This was later done
  *properly* with receiver inference (see footnote ³ above) — parse `.Member` AND
  qualify it with the inferred `With`-target type, or drop it. That version ships.

The first two were reverted; the third (continuation) and the proper `With`-receiver
inference are in the shipped build.

### Bracket-depth scanner (attempted, blocked by tree-sitter)

The "correct" fix the global-scanner note pointed at — a depth-aware scanner that
suppresses newlines *only* inside real brackets — was then built: the brackets
`( ) { }` and `_newline` were made external tokens and a scanner tracked nesting
`depth`, the idea being to swallow newlines at depth > 0 and terminate at depth 0.
Depth tracking worked (multi-line arg/param lists parsed). But **tree-sitter's
external scanner cannot cleanly *suppress* a token**: returning `false` after
`advance(…, /*skip*/true)` does not commit the consumed newline, so the only way
to "swallow" it is to *emit* a `_newline` the grammar then consumes via
`repeat($._newline)` — which is exactly the bounded grammar-rule approach already
shipped, now with extra machinery and no added coverage (it still can't reach the
depth-0 chain/`With` cases). So the scanner was reverted too. The grammar-rule
continuation handling is the practical optimum for tree-sitter.

These continuation shapes remain a large source of the ~66% non-clean parses, and
the `With` case is now handled with receiver inference (footnote ³). What's left is
no longer a grammar problem — it needs a parser that isn't tree-sitter.

## Known gaps (follow-ups)

- Leading-dot method chains and assignment/return continuations are unparsed
  (≈66% of files still have *some* error). Three grammar approaches were
  benchmarked and reverted (naive newline-tolerance and a global scanner regress
  call edges; a bracket-depth scanner is blocked by tree-sitter suppression
  semantics — see above). `With`-block members are now handled via receiver
  inference in the extractor, not grammar changes.
- A multi-namespace `Imports A, B` line keeps only the first namespace.
- No VB framework resolvers (ASP.NET Web Forms / WinForms event wiring).
